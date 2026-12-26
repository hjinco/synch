export type RefreshSettings = () => void;

export interface SyncRowSettingControls {
  refreshSyncStatus(): void;
  refreshBlockedFileWarning(): void;
  dispose(): void;
}

export interface StorageRowSettingControls {
  refreshStorageStatus(): void;
  dispose(): void;
}

export interface ConflictRowSettingControls {
  refreshConflictCount(): void;
}
