import type { SyncConflictPolicy } from "../rules/types";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { RecoveryDeps, RecoveryStore } from "../recovery/contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncCursorStore, SyncStore } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { PullRollbackEvent } from "../pull-contracts";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";

export interface PullDeps extends RecoveryDeps, FileSyncCallbacks {
  diagnostics?: SyncDiagnostics;
  getConflictPolicy?: () => SyncConflictPolicy;
  eventGate?: SyncEventGateLike;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  shouldUseLatestRemoteVersion?: (path: string) => boolean;
  prepareConcurrency?: number;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  now?: () => number;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPullStore | null;
  getDeviceFileRulesVersion?: () => number | undefined;
  applyWindowSize?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onRemoteStatesChange?: () => void;
}

/** Rust reads and writes entry records through the tables. Pull also needs the cursor, blobs and journals. */
export interface SyncPullStore extends RecoveryStore, SyncCursorStore, Pick<SyncStore, "deferredFiles"> {}
