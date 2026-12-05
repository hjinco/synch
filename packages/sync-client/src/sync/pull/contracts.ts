import type { SyncConflictPolicy, SyncEngineContract } from "@synch/sync-engine";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncEventRecorderStore } from "../local/events/recorder";
import type { RecoveryDeps, RecoveryStore } from "../recovery/contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncEntryStore, SyncLocalEntryStore, SyncMutationStore, SyncRemoteEntryStore } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { PullConflictEvent, PullEntryStateManifestItem, PullMode, PullRollbackEvent } from "./types";

export interface PullEntryStateApplierDeps extends RecoveryDeps, FileSyncCallbacks {
  engine: Pick<SyncEngineContract, "selectManifest" | "planPull" | "groupPull" | "planConflict" | "mergeText" | "planLocalChange" | "checkpoint">;
  diagnostics?: SyncDiagnostics;
  getConflictPolicy?: () => SyncConflictPolicy;
  eventGate?: SyncEventGateLike;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  shouldUseLatestRemoteVersion?: (path: string) => boolean;
  prepareConcurrency?: number;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  now?: () => number;
}

export interface PullEntryStateApplyResult {
  entriesApplied: number;
  filesWritten: number;
  filesDeleted: number;
  conflictsCreated: number;
}

export type { PullConflictEvent, PullEntryStateManifestItem, PullRollbackEvent };

export interface PullEntryStateStore
  extends RecoveryStore, SyncEventRecorderStore,
    Pick<SyncEntryStore, "deleteEntry">,
    Pick<SyncRemoteEntryStore, "clearRemoteState" | "getRemoteStateById">,
    Pick<SyncLocalEntryStore, "clearLocalState" | "getLocalStateById">,
    Pick<SyncMutationStore, "listDirtyEntries" | "markEntryDirty" | "getDirtyEntryMutation"> {}

export type PullEntryStateWindowApplyResult = PullEntryStateApplyResult & {
  completedStates: Array<{ entryId: string; revision: number }>;
  deferred: PullEntryStateManifestItem[];
};

export interface PullWindowOptions {
  finalWindow: boolean;
  mode?: PullMode;
  selection?: { hasMovedFrom(entryId: string, path: string): Promise<boolean> };
  checkSelection?: () => void;
}
