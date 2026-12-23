import type {
  SyncConflictPolicy,
  SyncFileRules,
  VaultConfigSyncRules,
} from "@synch/sync-runtime/rules";
import type { UserVisibleSyncProgress } from "@synch/sync-runtime";
import type { AuthReadiness } from "@synch/sync-client/auth";
import type {
  SynchDeletedFileCursor,
  SynchDeletedFilesPage,
  SynchDeletedFilesPurgeResult,
  SynchDeletedFile,
  SynchDeletedFilesRestoreResult,
  SynchBlockedSyncFile,
  SynchCommunityPluginUpdateStatus,
  SynchServerCompatibilityStatus,
  SynchStorageStatus,
  SynchStorageDisplayState,
  SynchSyncLogs,
  SynchSubscriptionStatus,
  SynchSyncState,
  SynchVersionPreview,
} from "../contracts";

export interface SynchSettingsController {
  getCommunityPluginUpdateStatus(): SynchCommunityPluginUpdateStatus;
  ensureCommunityPluginUpdateCheck(): Promise<void>;
  retryCommunityPluginUpdateCheck(): Promise<void>;
  getServerCompatibilityStatus(): SynchServerCompatibilityStatus;
  getOrganizationRole(): string | null;
  isOrganizationRoleApiUnavailable(): boolean;
  ensureVaultSettings(): Promise<void>;
  getSubscriptionStatus(): SynchSubscriptionStatus;
  ensureSubscriptionStatusCheck(): Promise<void>;
  retrySubscriptionStatusCheck(): Promise<void>;
  openBillingManagementPage(): void;
  openUpgradePage(): void;
  getAuthReadiness(): AuthReadiness | { state: "checking" };
  retryConnection(): Promise<void>;
  ensureAuthDisplayName(): Promise<void>;
  getAuthStatusLabel(): string;
  getSyncState(): SynchSyncState;
  getSyncPercent(): number;
  getSyncProgress(): UserVisibleSyncProgress;
  getSyncLogs(): SynchSyncLogs;
  clearSyncLogs(): void | Promise<void>;
  subscribeSyncLogs(listener: () => void): () => void;
  listBlockedSyncFiles(): Promise<SynchBlockedSyncFile[]>;
  isSyncEnabled(): boolean;
  isPendingInitialSync(): boolean;
  hasUnsavedPause(): boolean;
  setSyncEnabled(enabled: boolean): Promise<void>;
  getConflictPolicy(): SyncConflictPolicy;
  setConflictPolicy(value: SyncConflictPolicy): Promise<void>;
  getSyncIntervalMs(): number;
  setSyncIntervalMs(value: number): Promise<void>;
  syncNow(): Promise<void>;
  getStorageStatus(): SynchStorageStatus | null;
  getStorageDisplayState(): SynchStorageDisplayState;
  watchStorageStatus(): void;
  unwatchStorageStatus(): void;
  getRemoteVaultName(): string | null;
  getRemoteVaultStatusLabel(): string;
  getApiBaseUrl(): string;
  hasAuthenticatedSession(): boolean;
  isDeviceLoginInProgress(): boolean;
  hasConnectedRemoteVault(): boolean;
  beginDeviceLogin(): Promise<void>;
  cancelDeviceLogin(): void;
  signOutDevice(): Promise<void>;
  createRemoteVaultFromPrompt(): Promise<void>;
  connectRemoteVaultFromPrompt(): Promise<void>;
  openRemoteVaultManagementPage(): void;
  openVaultSharing(): Promise<void>;
  openExportDeviceSetup(): Promise<void>;
  openImportSetupUri(): Promise<void>;
  changeVaultPassword(): Promise<void>;
  disconnectRemoteVault(): Promise<void>;
  updateApiBaseUrl(value: string): Promise<void>;
  getSyncFileRules(): SyncFileRules;
  getVaultConfigSyncRules(): VaultConfigSyncRules;
  updateSyncFileRule<K extends keyof SyncFileRules>(key: K, value: SyncFileRules[K]): Promise<void>;
  updateExcludedFolders(paths: string[]): Promise<void>;
  listSelectableExcludedFolderPaths(): string[];
  updateExcludedPatterns(patterns: string[]): Promise<void>;
  listVaultFilePaths(): string[];
  updateIncludedHiddenFolders(paths: string[]): Promise<void>;
  listSelectableIncludedHiddenFolderPaths(): Promise<string[]>;
  updateVaultConfigSyncRule<K extends keyof VaultConfigSyncRules>(
    key: K,
    value: VaultConfigSyncRules[K],
  ): Promise<void>;
  openConflictPane(): Promise<void>;
  openVersionHistoryPane(): Promise<void>;
  getConflictCount(): number;
  listDeletedFiles(
    before: SynchDeletedFileCursor | null,
    limit: number,
  ): Promise<SynchDeletedFilesPage>;
  previewDeletedFile(entryId: string, fallbackPath: string): Promise<SynchVersionPreview>;
  restoreDeletedFiles(files: SynchDeletedFile[]): Promise<SynchDeletedFilesRestoreResult>;
  purgeDeletedFiles(files: SynchDeletedFile[]): Promise<SynchDeletedFilesPurgeResult>;
}
