export type RefreshSettings = () => void;

export interface SyncRowSettingControls {
  refreshSyncStatus(): void;
  refreshBlockedFileWarning(): void;
}

export interface StorageRowSettingControls {
  refreshStorageStatus(): void;
}

export interface ConflictRowSettingControls {
  refreshConflictCount(): void;
}

export interface BlockedFileWarningControls {
  refreshBlockedFileWarning(): void;
}

export interface ProgressBarControl {
  setValue(value: number): ProgressBarControl;
}
