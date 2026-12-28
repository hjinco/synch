import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { ConflictFileWriter } from "../../src/host/conflict";
import type { SyncContentRuntimeDeps } from "@synch/sync-runtime/content";
import type { FileSyncEvent as HostFileEvent } from "@synch/sync-runtime";
import type { PushConflictEvent, PullConflictEvent, PullRollbackEvent } from "../../src/host/events";
import type { SyncBlobClient } from "../../src/transport/transfer/blob-client";
import type { SyncConflictPolicy } from "@synch/sync-runtime/rules";
import type { SyncVaultAccess, SyncVaultFile } from "@synch/sync-runtime/vault";
import { fileReads, pathAccess, vaultFiles } from "../../src/host/files";
import type { TestVault } from "./platform";

type FileSyncEvent = { operation: "upsert" | "delete"; path: string };

export interface FileSyncCallbacks {
  onFileSyncStarted?: (event: FileSyncEvent) => void;
  onFileSyncCompleted?: (event: FileSyncEvent & { revision: number }) => void;
  onFileSyncFailed?: (event: FileSyncEvent & { reason: string }) => void;
}

export interface TransferStage {
  operationId: number;
  path: string;
  stage: string;
  status: "started" | "completed" | "failed";
  sizeBytes?: number;
}

function fileCallbacks(deps: Dependencies) {
  let next = 0;
  const observe = deps.onTransferStage;
  return {
    onFileSync(event: HostFileEvent) {
      const { operation, path } = event;
      switch (event.type) {
        case "file_sync_started": return deps.onFileSyncStarted?.({ operation, path });
        case "file_sync_completed": return deps.onFileSyncCompleted?.({ operation, path, revision: event.revision });
        case "file_sync_failed": return deps.onFileSyncFailed?.({ operation, path, reason: event.reason });
      }
    },
    probeTransfer: observe && ((path, sizeBytes) => {
      const operationId = next++;
      return {
        resized(bytes) { sizeBytes = bytes; },
        stage(stage, status) { observe({ operationId, stage, status, path, sizeBytes }); },
      };
    }),
  } satisfies TestVault;
}

interface Dependencies extends FileSyncCallbacks, SyncContentRuntimeDeps {
  onTransferStage?: (stage: TransferStage) => void;
  getRemoteVaultKey: () => Uint8Array;
  getSyncToken: () => Promise<SyncTokenResponse>;
  prepareConcurrency?: number;
  now?: () => number;
}

export interface PushDeps extends Dependencies {
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  fileReader: Parameters<typeof fileReads>[0];
  conflictFileWriter?: ConflictFileWriter;
  onConflict?: (event: PushConflictEvent) => void;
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
    ...fileCallbacks(deps),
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
    ...fileCallbacks(deps),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    blobs: deps.blobClient,
    conflict(event) {
      if (!("reason" in event)) throw new Error("Unexpected upload conflict during pull");
      deps.onConflict?.(event);
    },
    rollback: event => deps.onRollbackDetected?.(event),
    policy: () => deps.getConflictPolicy?.(),
    now: () => (deps.now ?? Date.now)(),
    concurrency: deps.prepareConcurrency,
    windowSize: deps.applyWindowSize,
  } satisfies TestVault;
}
