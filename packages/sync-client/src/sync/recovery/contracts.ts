import type { PullConflictEvent } from "../conflict/events";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { DeviceFileExclusion } from "../rules/vault-path-policy";
import type { SyncStore } from "../store/ports";
import type { SyncVaultAccess } from "../vault/ports";

export interface RecoveryDeps extends SyncContentRuntimeDeps {
  vaultAdapter: SyncVaultAccess;
  getRemoteVaultKey: () => Uint8Array;
  isDeviceFileExcluded?: DeviceFileExclusion;
  shouldApplyRemotePath?: (path: string, deleted: boolean) => boolean;
  onLocalMutationQueued?: () => void;
  onConflict?: (event: PullConflictEvent) => void;
}

export type RecoveryStore = Pick<SyncStore,
  | "textMerges" | "getEntryById" | "getEntryByPath" | "getEntryStateById" | "getLocalStateByPath"
  | "applyLocalState" | "applyRemoteState" | "upsertEntry" | "applyReconcileEntryUpdates"
  | "replaceDirtyEntry" | "clearDirtyEntryByMutationId" | "getBlob" | "putBlob"
>;
