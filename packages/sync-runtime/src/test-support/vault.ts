import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { PullConflictEvent, PullRollbackEvent } from "../pull-contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncConflictPolicy } from "../rules/types";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess, SyncVaultFile } from "../vault/ports";
import { fileReads, pathAccess, vaultFiles } from "../host/files";
import { keySource } from "../crypto/web-crypto";
import { downloadBytes, downloadLog, uploadBytes, uploadLog, type VaultPlatform } from "../host/vault";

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
  eventGate?: SyncEventGateLike;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  applyWindowSize?: number;
}

export function uploadFixture(deps: PushDeps) {
  const writer = deps.conflictFileWriter;
  return {
    ...keySource(deps),
    ...pathAccess(deps.fileReader),
    ...fileReads(deps.fileReader, deps.contentRuntime, writer, deps.lookupFile),
    ...uploadLog(deps, deps.diagnostics),
    ...(writer && { exists: (path: string) => writer.exists(path) }),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    upload: uploadBytes(deps.blobClient),
    conflict: event => deps.onConflict?.(event),
    concurrency: deps.prepareConcurrency,
    now: () => (deps.now ?? Date.now)(),
  } satisfies Partial<VaultPlatform>;
}

export function downloadFixture(deps: PullDeps) {
  const vault = deps.vaultAdapter;
  return {
    ...keySource(deps),
    ...pathAccess(vault),
    ...fileReads(vault, deps.contentRuntime, vault),
    ...vaultFiles(vault, deps.eventGate),
    ...downloadLog(deps, deps.diagnostics),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    download: downloadBytes(deps.blobClient),
    conflict(event) {
      if (!("reason" in event)) throw new Error("Unexpected upload conflict during pull");
      deps.onConflict?.(event);
    },
    rollback: event => deps.onRollbackDetected?.(event),
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    now: () => (deps.now ?? Date.now)(),
    concurrency: deps.prepareConcurrency,
    windowSize: deps.applyWindowSize,
  } satisfies Partial<VaultPlatform>;
}
