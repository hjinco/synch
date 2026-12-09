import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncDiagnosticEvent, SyncDiagnostics } from "../diagnostics/types";
import type { PullConflictEvent, PullRollbackEvent } from "../pull-contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncConflictPolicy } from "../rules/types";
import type { SyncVaultAccess, SyncVaultFile } from "../vault/ports";
import { fileReads, pathAccess, vaultFiles } from "../host/files";
import type { TestVault } from "./platform";

type FileSyncEvent = { operation: "upsert" | "delete"; path: string };

export interface FileSyncCallbacks {
  onFileSyncStarted?: (event: FileSyncEvent) => void;
  onFileSyncCompleted?: (event: FileSyncEvent & { revision: number }) => void;
  onFileSyncFailed?: (event: FileSyncEvent & { reason: string }) => void;
}

// Standalone fixtures expose file callbacks separately from transfer diagnostics.
function fileEvents(deps: Dependencies) {
  return {
    record(event: SyncDiagnosticEvent) {
      switch (event.type) {
        case "file_transfer_stage":
          deps.diagnostics?.record(event);
          break;
        case "file_sync_started":
          deps.onFileSyncStarted?.({ operation: event.operation, path: event.path });
          break;
        case "file_sync_completed":
          if (event.revision === undefined) throw new Error("Missing file revision");
          deps.onFileSyncCompleted?.({ operation: event.operation, path: event.path, revision: event.revision });
          break;
        case "file_sync_failed":
          if (event.operation !== "upsert" && event.operation !== "delete") throw new Error("Unexpected file operation");
          deps.onFileSyncFailed?.({ operation: event.operation, path: event.path, reason: event.reason });
          break;
      }
    },
    async flush() { await deps.diagnostics?.flush?.(); },
  };
}

interface Dependencies extends FileSyncCallbacks, SyncContentRuntimeDeps {
  diagnostics?: SyncDiagnostics;
  getRemoteVaultKey: () => Uint8Array;
  getSyncToken: () => Promise<SyncTokenResponse>;
  prepareConcurrency?: number;
  now?: () => number;
}

export interface PushDeps extends Dependencies {
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  fileReader: Parameters<typeof fileReads>[0];
  conflictFileWriter?: ConflictFileWriter;
  onConflict?: (event: { entryId: string; op: "upsert" | "delete"; originalPath: string; conflictPath: string | null }) => void;
  lookupFile?: (path: string) => Promise<SyncVaultFile | null>;
}

export interface PullDeps extends Dependencies {
  vaultAdapter: SyncVaultAccess;
  onConflict?: (event: PullConflictEvent) => void;
  getConflictPolicy?: () => SyncConflictPolicy;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  applyWindowSize?: number;
}

export function uploadFixture(deps: PushDeps) {
  const writer = deps.conflictFileWriter;
  return {
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    ...pathAccess(deps.fileReader),
    ...fileReads(deps.fileReader, deps.contentRuntime, writer, deps.lookupFile),
    uploadEvents: fileEvents(deps),
    ...(writer && { exists: (path: string) => writer.exists(path) }),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    blobs: deps.blobClient,
    conflict: event => deps.onConflict?.(event),
    concurrency: deps.prepareConcurrency,
    now: () => (deps.now ?? Date.now)(),
  } satisfies TestVault;
}

export function downloadFixture(deps: PullDeps) {
  const vault = deps.vaultAdapter;
  return {
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    ...pathAccess(vault),
    ...fileReads(vault, deps.contentRuntime, vault),
    ...vaultFiles(vault),
    downloadEvents: fileEvents(deps),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    blobs: deps.blobClient,
    conflict(event) {
      if (!("reason" in event)) throw new Error("Unexpected upload conflict during pull");
      deps.onConflict?.(event);
    },
    rollback: event => deps.onRollbackDetected?.(event),
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    now: () => (deps.now ?? Date.now)(),
    concurrency: deps.prepareConcurrency,
    windowSize: deps.applyWindowSize,
  } satisfies TestVault;
}
