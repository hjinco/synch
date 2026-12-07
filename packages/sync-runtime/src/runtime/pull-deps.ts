import type { SyncConflictPolicy } from "../rules/types";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncEventRecorderStore } from "../local/events/recorder";
import type { RecoveryDeps, RecoveryStore } from "../recovery/contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncCursorStore, SyncEntryStore, SyncLocalEntryStore, SyncMutationStore, SyncRemoteEntryStore, SyncStore } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { PullRollbackEvent } from "../pull-contracts";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";

export interface SyncPullServiceDeps extends RecoveryDeps, FileSyncCallbacks {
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
  assertFileRulesScanned?: () => void;
  applyWindowSize?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onRemoteStatesChange?: () => void;
}

export interface SyncPullStore
  extends RecoveryStore, SyncEventRecorderStore, SyncCursorStore, Pick<SyncStore, "deferredFiles">,
    Pick<SyncEntryStore, "deleteEntry">,
    Pick<SyncRemoteEntryStore, "clearRemoteState" | "getRemoteStateById" | "listRemoteStates">,
    Pick<SyncLocalEntryStore, "clearLocalState" | "getLocalStateById">,
    Pick<SyncMutationStore, "listDirtyEntries" | "markEntryDirty" | "getDirtyEntryMutation"> {}
