import type { PullConflictEvent } from "../pull-contracts";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncEntryTables, SyncStore } from "../store/ports";
import type { DeviceFileExclusion, SyncVaultAccess } from "../vault/ports";

export interface RecoveryDeps extends SyncContentRuntimeDeps {
  vaultAdapter: SyncVaultAccess;
  getRemoteVaultKey: () => Uint8Array;
  isDeviceFileExcluded?: DeviceFileExclusion;
  shouldApplyRemotePath?: (path: string, deleted: boolean) => boolean;
  onLocalMutationQueued?: () => void;
  onConflict?: (event: PullConflictEvent) => void;
}

export type RecoveryStore = SyncEntryTables & Pick<SyncStore,
  | "textMerges" | "getEntryById" | "getEntryByPath" | "getEntryStateById" | "getLocalStateByPath"
  | "applyLocalState" | "applyRemoteState" | "upsertEntry" | "applyReconcileEntryUpdates"
  | "replaceDirtyEntry" | "clearDirtyEntryByMutationId" | "getBlob" | "putBlob"
>;
