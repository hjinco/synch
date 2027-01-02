import {
  normalizeVaultPath,
  type SyncFileRules,
  type SyncConflictPolicy,
  type VaultConfigSyncRules,
  isReservedSyncPath,
} from "@synch/sync-runtime/rules";
import { ObsidianKeyReceiverStore } from "../adapters/key-receiver-storage";
import { unwrapRemoteVaultKeyWithPassword } from "@synch/vault-crypto";
import { checkServerHealth } from "../adapters/server-health";
import { getDefaultApiBaseUrl, parseApiBaseUrlInput } from "../config";
import type { FileRuleUpdate } from "../settings/store";
import { SharingModal } from "../ui/sharing/sharing-modal";
import { IncorrectCurrentPasswordError, openChangeVaultPasswordModal } from "../ui/remote-vault/change-password-modal";
import { DeletedFilesModal } from "../ui/settings/modals";
import { SyncLogsModal } from "../ui/settings/sync-logs-modal";
import type { UserVisibleSyncProgress } from "@synch/sync-runtime";
import { Notice, Platform, type Plugin, TFolder } from "obsidian";
import { showActionNotice } from "../ui/status/action-notice";
import { openSynchSettings } from "../ui/status/status-bar";

import { ObsidianSyncApplication } from "./sync-application";
import { SynchVaultSettingsService } from "./vault-settings-service";
import { SynchSubscriptionService } from "./subscription-service";
import { defaultHttpClient } from "../adapters/http";
import {
  openExternalUrl,
  SYNCH_DEVICE_LOGIN_RETURN_URI,
} from "../adapters/external-browser";
import { AuthClient, type AuthReadiness } from "@synch/sync-client/auth";
import {
  RemoteVaultClient,
  SharingClient,
  SharingManager,
  SyncAccessClient,
  type SyncTokenResponse,
  isRemoteVaultUnavailableError,
} from "@synch/sync-client/remote";

import {
  getSynchLocale,
  normalizeSynchLanguagePreference,
  setSynchLanguagePreference,
  t,
  type SynchErrorContextKey,
  type SynchLanguagePreference,
} from "../i18n";
import { formatSynchErrorNotice } from "./status/error-notices";
import { formatAuthNotice, formatAuthStatusLabel } from "./status/auth-status-label";
import {
  formatRemoteVaultNotice,
  formatRemoteVaultStatusLabel,
} from "./status/remote-vault-status-label";

import type { SynchSettingsController } from "../ui/settings/controller";
import { SynchRemoteVaultController } from "../ui/remote-vault/remote-vault-controller";
import { SynchVersionHistoryController } from "../ui/version-history/version-history-controller";
import { SynchConflictController } from "../ui/conflicts/conflict-controller";
import type { ConflictAction } from "../ui/conflicts/conflict-files";
import type { ConflictPreview, ConflictSnapshot } from "../ui/conflicts/conflict-preview";
import type { SynchUiEvent } from "../ui/ui-events";
import type { HistoryRequestSource, VersionHistoryViewState } from "../ui/version-history/version-history-view";
import type {
  SynchDeletedFile,
  SynchDeletedFileCursor,
  SynchDeletedFilesPage,
  SynchDeletedFilesPurgeResult,
  SynchDeletedFilesRestoreResult,
  SynchEntryVersionCursor,
  SynchBlockedSyncFile,
  SynchCommunityPluginUpdateStatus,
  SynchConflictFile,
  SynchServerCompatibilityStatus,
  SynchStorageDisplayState,
  SynchStorageStatus,
  SynchSubscriptionStatus,
  SynchSyncState,
  SynchVersionPreview,
} from "../ui/contracts";

import { ObsidianSyncDiagnostics } from "../adapters/sync-diagnostics";
import type { SyncFailurePhase } from "@synch/sync-runtime";

import { getStorageDisplayState as resolveStorageDisplayState } from "../adapters/storage-warning";

// Server blob cleanup normally starts after 30 seconds of inactivity.
const STORAGE_RECHECK_DELAY_MS = 35_000;

export interface SynchPluginControllerDeps {
  plugin: Plugin;
  diagnostics?: ObsidianSyncDiagnostics;
  refreshUi: () => void;
  emitUiEvent?: (event: SynchUiEvent) => void;
}

export class SynchPluginController implements SynchSettingsController {
  private readonly plugin = this.deps.plugin;
  private readonly diagnostics = this.deps.diagnostics ?? new ObsidianSyncDiagnostics(this.plugin);
  private storageIssue: { status: SynchStorageStatus | null } | null = null;
  private storageRecheck?: number;
  private changingApiServer = false;
  private pendingConnectionRetry: Promise<void> | null = null;
  private readonly vaultSettingsService = new SynchVaultSettingsService({
    getRemoteVaultId: () => this.connectedVaultId(),
    getApiBaseUrl: () => this.getApiBaseUrl(),
    hasAuthenticatedSession: () => this.hasAuthenticatedSession(),
    getAuthSessionToken: () => this.authManager.getAuthSessionToken(),
    refreshUi: () => this.refreshUi(),
  });

  private readonly subscriptionService = new SynchSubscriptionService({
    getOrganizationId: () => this.vaultSettingsService.getOrganizationId(),
    getApiBaseUrl: () => this.getApiBaseUrl(),
    hasAuthenticatedSession: () => this.hasAuthenticatedSession(),
    getAuthSessionToken: () => this.authManager.getAuthSessionToken(),
    refreshUi: () => {
      this.refreshUi();
    },
  });
  private readonly application: ObsidianSyncApplication = new ObsidianSyncApplication({
    plugin: this.plugin,
    captureRecoveryFailure: () => this.diagnostics.captureRecoveryFailure(),
    notify: (message, timeout) => new Notice(message, timeout),
    pauseRequested: () => this.pauseRequested,
    auth: {
      getLocale: () => getSynchLocale(),
      deviceLoginReturnUri: SYNCH_DEVICE_LOGIN_RETURN_URI,
      openExternalUrl: url => openExternalUrl(url, { redirectLocalhost: true }),
      notify: event => new Notice(formatAuthNotice(event, this.authManager.getAuthStatus())),
    },
    vault: {
      getCachedVaultName: () => this.vaultSettingsService.getVaultName(),
      notify: event => new Notice(formatRemoteVaultNotice(event)),
    },
    sync: {
      diagnostics: this.diagnostics,
      notifyError: (error, phase) => {
        const context = getErrorContextKeyForPhase(phase);
        if (Platform.isMobile) {
          showActionNotice(formatSynchErrorNotice(error, context), t("diagnostics.open"), () => this.openSyncLogs());
        } else {
          this.notifyError(error, context);
        }
      },
      formatSyncConflictNotice: (event, hideNotice) => {
        if (!event.conflictPath) {
          return t("sync.conflictRemoteKept", { path: event.originalPath });
        }

        this.conflictController.queueCountRefresh();
        const text = event.reason === "remote_path_collision"
          ? t("sync.pathCollision", { path: event.conflictPath })
          : t("sync.conflictLocalSaved", { path: event.conflictPath });
        return this.buildSyncConflictNoticeFragment(text, hideNotice);
      },
      formatRollbackDetectedNotice: (event) =>
        t("sync.rollbackDetected", { path: event.path ?? event.entryId }),
      onSyncStatusChange: () => {
        if (this.syncController.getSyncState() === "up_to_date") {
          this.clearStorageIssue();
        }
        this.emitUiEvent({ type: "sync-status-changed" });
      },
      onStorageStatusChange: () => {
        this.emitUiEvent({ type: "storage-status-changed" });
      },
      onBlockedSyncFilesChange: () => {
        this.emitUiEvent({ type: "blocked-file-changed" });
      },
      onSyncPaused: () => this.pauseAfterSyncError(),
      onStorageQuotaExceeded: async () => {
        const issue = { status: null };
        this.storageIssue = issue;
        await this.pauseAfterSyncError();
        if (this.storageIssue !== issue) return;
        void this.refreshPausedStorage();
        this.emitUiEvent({ type: "storage-status-changed" });
        if (Platform.isMobile) {
          showActionNotice(t("storage.quotaExceeded"), t("status.openSettings"), () => openSynchSettings(this.plugin));
        } else {
          new Notice(t("storage.quotaExceeded"));
        }
      },
    },
    onStoreReady: () => this.versionHistoryController.updateStoreAvailability("ready"),
    notifyError: (error, contextKey) => this.notifyError(error, contextKey),
    emitUiEvent: event => this.emitUiEvent(event),
    refreshUi: () => this.refreshUi(),
    onVaultChanged: () => {
      this.clearStorageIssue();
      this.vaultSettingsService.clear();
      this.subscriptionService.clearSubscriptionStatus();
    },
    onVaultUnavailable: () => this.clearStorageIssue(),
    onStop: () => {
      this.conflictController.stop();
      this.cancelStorageRecheck();
      this.storageIssue = null;
      this.vaultSettingsService.clear();
      this.subscriptionService.clearSubscriptionStatus();
    },
  });
  private readonly updateService = this.application.updates;
  private readonly settingsStore = this.application.settings;
  private readonly authManager = this.application.auth;
  private readonly sessionStore = this.application.sessionStore;
  private readonly remoteVaultManager = this.application.vault;
  private readonly syncController = this.application.sync;
  private readonly readinessCoordinator = this.application.readiness;
  private readonly startup = this.application.startup;
  private readonly versionHistoryController = new SynchVersionHistoryController({
    plugin: this.plugin,
    history: this.syncController.history,
    isSyncEnabled: () => this.isSyncEnabled(),
    getSyncFileRules: () => this.getSyncFileRules(),
    hasAuthenticatedSession: () => this.hasAuthenticatedSession(),
    hasConnectedRemoteVault: () => this.hasConnectedRemoteVault(),
    refreshUi: () => this.refreshUi(),
  });
  private readonly conflictController = new SynchConflictController({
    plugin: this.plugin,
    onConflictCountChange: () => {
      this.emitUiEvent({ type: "conflict-count-changed" });
    },
  });
  private readonly remoteVaultController = new SynchRemoteVaultController({
    plugin: this.plugin,
    remoteVaultManager: this.remoteVaultManager,
    syncController: this.syncController,
    clearSyncTokenState: () => {
      this.clearSyncTokenState();
    },
    getApiBaseUrl: () => this.getApiBaseUrl(),
    getStoredRemoteVaultId: () => this.sessionStore.getStoredRemoteVaultId(),
    createVaultAccessContext: () => this.createVaultAccessContext(),
    hasConnectedRemoteVault: () => this.hasConnectedRemoteVault(),
    initializeSyncStoreForActiveRemoteVault: async () => {
      await this.readinessCoordinator.initializeSyncStoreForActiveRemoteVault();
    },
    ensureAutoSyncState: async () => {
      await this.ensureAutoSyncState();
    },
    resetSyncConnection: async () => {
      await this.readinessCoordinator.resetSyncConnection();
    },
    notifyError: (error, contextKey) => {
      this.notifyError(error, contextKey);
    },
  });

  constructor(private readonly deps: SynchPluginControllerDeps) {}

  async initialize(layoutReady: Promise<void>): Promise<void> {
    this.diagnostics.initialize();
    try {
      await this.application.initialize(layoutReady);
    } catch (error) {
      if (!this.application.signal.aborted) {
        // Keep the opt-in switch and the diagnostic-only command alive.
        await this.application.stop().catch(() => {});
      }
      throw error;
    }
  }

  /** Vault operations need the loaded file index and initial authentication. */
  waitForStartup(): Promise<boolean> {
    return this.startup.waitForStartup();
  }

  async stop(): Promise<void> {
    await this.diagnostics.close(this.application.stop());
  }

  queueQuitInFlightSyncWait(
    tasks: { addPromise: (promise: Promise<unknown>) => void },
    timeoutMs: number,
  ): void {
    this.syncController.queueQuitInFlightSyncWait(tasks, timeoutMs);
  }

  registerVaultEvents(): void {
    this.application.registerVaultEvents();
  }

  startInitialSync(): Promise<void> {
    return this.startup.startInitialSync();
  }

  ensureAutoSyncState(): Promise<void> {
    return this.readinessCoordinator.ensureAutoSyncState();
  }

  queueAutoSyncResume(): void {
    this.startup.queueAutoSyncResume();
  }

  getCommunityPluginUpdateStatus(): SynchCommunityPluginUpdateStatus {
    return this.updateService.getCommunityPluginUpdateStatus();
  }

  getServerCompatibilityStatus(): SynchServerCompatibilityStatus {
    return this.updateService.getServerCompatibilityStatus();
  }

  async ensureCommunityPluginUpdateCheck(): Promise<void> {
    await this.updateService.ensureCommunityPluginUpdateCheck();
  }

  getOrganizationRole(): string | null {
    return this.vaultSettingsService.getOrganizationRole();
  }

  isOrganizationRoleApiUnavailable(): boolean {
    return this.vaultSettingsService.isOrganizationRoleApiUnavailable();
  }

  async ensureVaultSettings(): Promise<void> {
    await this.vaultSettingsService.ensureVaultSettings();
  }

  getSubscriptionStatus(): SynchSubscriptionStatus {
    return this.subscriptionService.getSubscriptionStatus();
  }

  async ensureSubscriptionStatusCheck(): Promise<void> {
    await this.subscriptionService.ensureSubscriptionStatusCheck();
  }

  async retrySubscriptionStatusCheck(): Promise<void> {
    await this.subscriptionService.retrySubscriptionStatusCheck();
  }

  openBillingManagementPage(): void {
    this.subscriptionService.openBillingManagementPage();
  }

  openUpgradePage(): void {
    this.subscriptionService.openUpgradePage();
  }

  async ensureAuthDisplayName(): Promise<void> {
    if (this.hasAuthenticatedSession()) await this.authManager.ensureDisplayName();
  }

  async showAuthStatus(): Promise<void> {
    const signal = this.readinessCoordinator.connectionSignal;
    await this.ensureAuthDisplayName();
    if (!signal.aborted) new Notice(this.getAuthStatusLabel());
  }

  getAuthStatusLabel(): string {
    return this.startup.isPending ? t("loading") : formatAuthStatusLabel(this.authManager.getAuthStatus());
  }

  getAuthReadiness(): AuthReadiness | { state: "checking" } {
    return this.startup.isPending ? { state: "checking" } : this.authManager.getReadiness();
  }

  retryConnection(): Promise<void> {
    this.pendingConnectionRetry ??= this.runConnectionRetry().finally(() => {
      this.pendingConnectionRetry = null;
    });
    return this.pendingConnectionRetry;
  }

  private async runConnectionRetry(): Promise<void> {
    try {
      const readiness = await this.authManager.refreshReadiness();
      if (readiness.state === "pending_network") {
        this.syncController.markOffline();
        return;
      }
      await this.readinessCoordinator.ensureAutoSyncState();
    } finally {
      this.refreshUi();
    }
  }

  hasAuthenticatedSession(): boolean {
    return this.application.hasAuthenticatedSession();
  }

  isChangingApiServer(): boolean {
    return this.changingApiServer;
  }

  isDeviceLoginInProgress(): boolean {
    return this.authManager.isDeviceLoginInProgress();
  }

  cancelDeviceLogin(): void {
    this.authManager.cancelDeviceLogin();
  }

  getRemoteVaultStatusLabel(): string {
    const status = this.remoteVaultManager.getRemoteVaultStatus();
    return status.state === "loaded" ? status.label : formatRemoteVaultStatusLabel(status);
  }

  async showRemoteVaultStatus(): Promise<void> {
    const session = this.remoteVaultManager.getActiveSession();
    let name = session && (this.vaultSettingsService.getVaultName() ?? session.summary.vaultName);
    if (session && !name && this.hasAuthenticatedSession()) {
      const signal = this.readinessCoordinator.connectionSignal;
      const token = this.authManager.getAuthSessionToken();
      try {
        const vaults = await this.remoteVaultManager.listRemoteVaults();
        name = vaults.find(vault => vault.id === session.summary.vaultId)?.name;
      } catch {
        // The local connection is still useful when the server is offline.
      }
      if (signal.aborted || token !== this.authManager.getAuthSessionToken() ||
          session !== this.remoteVaultManager.getActiveSession()) return;
    }
    new Notice(name
      ? t("vault.loaded", { label: name })
      : formatRemoteVaultStatusLabel(this.remoteVaultManager.getRemoteVaultStatus()));
  }

  private connectedVaultId(): string | null {
    return this.application.connectedVaultId();
  }

  hasConnectedRemoteVault(): boolean {
    return this.remoteVaultManager.hasConnectedRemoteVault();
  }

  getSyncState(): SynchSyncState {
    if (this.getServerCompatibilityStatus().state === "sync_unavailable") return "paused";
    if (this.updateService.isSyncBlocked()) {
      return "update_required";
    }

    return this.syncController.getSyncState();
  }

  getSyncPercent(): number {
    return this.syncController.getSyncPercent();
  }

  getSyncProgress(): UserVisibleSyncProgress {
    return this.syncController.getSyncProgress();
  }

  isRecordingSyncLogs(): boolean {
    return this.diagnostics.recording;
  }

  setRecordingSyncLogs(enabled: boolean): void {
    if (!this.diagnostics.setRecording(enabled)) {
      new Notice(enabled ? t("diagnostics.enableFailed") : t("diagnostics.disableFailed"));
    }
    this.refreshUi();
  }

  openSyncLogs(): void {
    new SyncLogsModal(this.plugin.app, this.diagnostics, enabled => this.setRecordingSyncLogs(enabled)).open();
  }

  openDeletedFiles(): void {
    new DeletedFilesModal(this.plugin.app, {
      listDeletedFiles: async (before, limit) =>
        await this.listDeletedFiles(before, limit),
      previewDeletedFile: async (entryId, fallbackPath) =>
        await this.previewDeletedFile(entryId, fallbackPath),
      restoreDeletedFiles: async (files) => {
        const result = await this.restoreDeletedFiles(files);
        this.refreshUi();
        return result;
      },
      purgeDeletedFiles: async (files) => {
        const result = await this.purgeDeletedFiles(files);
        this.refreshUi();
        return result;
      },
    }).open();
  }

  private syncEnabledRequest = 0;
  // A pause takes effect immediately, even if Obsidian cannot save it.
  private pauseRequested = false;

  isSyncEnabled(): boolean {
    return this.application.isSyncEnabled();
  }

  hasUnsavedPause(): boolean {
    return this.pauseRequested && this.settingsStore.getSnapshot().syncEnabled;
  }

  private async pauseAfterSyncError(): Promise<void> {
    try {
      await this.setSyncEnabled(false);
    } catch {
      new Notice(t("sync.pauseSaveFailed"));
    }
  }

  async setSyncEnabled(enabled: boolean): Promise<void> {
    const request = ++this.syncEnabledRequest;
    if (!enabled) {
      this.pauseRequested = true;
      this.syncController.stopAutoSyncAndMarkPaused();
      try {
        await this.settingsStore.updateSyncEnabled(false);
      } finally {
        this.refreshUi();
      }
      return;
    }

    if (!await this.waitForStartup() || request !== this.syncEnabledRequest) return;
    if (this.updateService.isSyncBlocked()) {
      new Notice(this.updateService.getSyncBlockedMessage());
      this.syncController.stopAutoSyncAndMarkNotReady();
      this.refreshUi();
      return;
    }

    const vaultId = this.connectedVaultId();
    if (vaultId && !this.isSyncEnabled() && this.hasAuthenticatedSession()) {
      const apiBaseUrl = this.getApiBaseUrl();
      const sessionToken = this.authManager.getAuthSessionToken();
      const signal = this.readinessCoordinator.connectionSignal;
      const isCurrent = () => !signal.aborted && request === this.syncEnabledRequest &&
        apiBaseUrl === this.getApiBaseUrl() && sessionToken === this.authManager.getAuthSessionToken() &&
        vaultId === this.connectedVaultId();
      try {
        const connection = await this.syncController.readStoredConnection();
        if (!isCurrent() || connection?.remoteVaultId !== vaultId) return;
        await new SyncAccessClient(defaultHttpClient).issueSyncToken(
          apiBaseUrl, sessionToken,
          { vaultId, localVaultId: connection.localVaultId, resumeSync: true },
        );
      } catch (error) {
        if (!isCurrent()) return;
        if (isRemoteVaultUnavailableError(error)) {
          await this.readinessCoordinator.disconnectUnavailableRemoteVault(error);
        } else {
          this.notifyError(error, "error.autoSyncResume");
        }
        return;
      }
      if (!isCurrent()) return;
      this.clearSyncTokenState();
    }

    const changed = await this.settingsStore.updateSyncEnabled(true);
    if (request !== this.syncEnabledRequest) return;
    const resumed = changed || this.pauseRequested;
    this.pauseRequested = false;
    if (resumed) this.refreshUi();
    await this.ensureAutoSyncState();
    if (resumed && this.isSyncEnabled()) this.versionHistoryController.refreshWaitingViews();
  }

  getConflictPolicy(): SyncConflictPolicy {
    return this.settingsStore.getSnapshot().conflictPolicy;
  }

  async setConflictPolicy(value: SyncConflictPolicy): Promise<void> {
    if (await this.settingsStore.updateConflictPolicy(value)) {
      this.refreshUi();
    }
  }

  getSyncIntervalMs(): number {
    return this.settingsStore.getSnapshot().syncIntervalMs;
  }

  async setSyncIntervalMs(value: number): Promise<void> {
    const changed = await this.settingsStore.updateSyncIntervalMs(value);
    if (!changed) {
      return;
    }

    this.refreshUi();
    if (this.isSyncEnabled()) {
      await this.ensureAutoSyncState();
    }
  }

  getLanguage(): SynchLanguagePreference {
    return this.settingsStore.getSnapshot().language;
  }

  async setLanguage(value: SynchLanguagePreference): Promise<void> {
    const changed = await this.settingsStore.updateLanguage(
      normalizeSynchLanguagePreference(value),
    );
    if (!changed || this.application.signal.aborted) return;

    setSynchLanguagePreference(this.settingsStore.getSnapshot().language);
    this.refreshUi();
    this.emitUiEvent({ type: "language-changed" });
    this.updateService.refreshNoticeLanguage();
    this.refreshConflictViews();
    this.versionHistoryController.refreshLanguage();
    this.emitUiEvent({ type: "blocked-file-changed" });
  }

  syncNow(): Promise<void> {
    return this.application.syncNow();
  }

  getStorageStatus(): SynchStorageStatus | null {
    return this.syncController.getStorageStatus() ?? this.storageIssue?.status ?? null;
  }

  hasStorageQuotaIssue(): boolean {
    return this.storageIssue !== null;
  }

  getStorageDisplayState(): SynchStorageDisplayState {
    return resolveStorageDisplayState(
      this.getStorageStatus(),
      this.hasStorageQuotaIssue(),
    );
  }

  getApiBaseUrl(): string {
    return this.settingsStore.getSnapshot().apiBaseUrl;
  }

  get presence() { return this.syncController.presence; }

  getSyncFileRules(): SyncFileRules {
    return this.application.getSyncFileRules();
  }

  getVaultConfigSyncRules(): VaultConfigSyncRules {
    return this.settingsStore.getSnapshot().vaultConfigSync;
  }

  listSelectableExcludedFolderPaths(): string[] {
    return this.plugin.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder)
      .map((folder) => folder.path)
      .filter((path) => path.length > 0)
      .filter((path) => !path.split("/").some((segment) => segment.startsWith(".")))
      .sort((left, right) => left.localeCompare(right));
  }

  async updateSyncFileRule<K extends keyof SyncFileRules>(
    key: K,
    value: SyncFileRules[K],
  ): Promise<void> {
    await this.updateSyncFileRules({
      [key]: value,
    });
  }

  async setMenuExclusion(
    key: "excludedFolders" | "excludedPatterns",
    value: string,
    excluded: boolean,
  ): Promise<boolean> {
    await this.updateSyncFileRules(current => ({
      [key]: excluded ? [...current[key], value] : current[key].filter(entry => entry !== value),
    }));
    // The runtime can report a failed write through onSyncError and still resolve.
    return this.getSyncFileRules()[key].includes(value) === excluded;
  }

  async updateExclusions(
    key: "excludedFolders" | "excludedPatterns",
    initial: string[],
    edited: string[],
  ): Promise<void> {
    // Apply only the editor's changes. A menu action or another editor may
    // have saved a different list since these settings were rendered.
    const original = new Set(initial);
    await this.updateSyncFileRules(current => {
      const saved = new Set(current[key]);
      const next = edited.filter(entry => !original.has(entry) || saved.has(entry));
      for (const entry of saved) {
        if (!original.has(entry)) next.push(entry);
      }
      return { [key]: next };
    });
  }

  listVaultFilePaths(): string[] {
    return this.plugin.app.vault
      .getFiles()
      .map((file) => file.path)
      .filter((path) => path.length > 0)
      .sort((left, right) => left.localeCompare(right));
  }

  async updateIncludedHiddenFolders(paths: string[]): Promise<void> {
    await this.updateSyncFileRules({
      includedHiddenFolders: paths,
    });
  }

  async updateVaultConfigSyncRule<K extends keyof VaultConfigSyncRules>(
    key: K,
    value: VaultConfigSyncRules[K],
  ): Promise<void> {
    await this.updateVaultConfigSyncRules({ [key]: value });
  }

  async listSelectableIncludedHiddenFolderPaths(): Promise<string[]> {
    const folders: string[] = [];
    await this.collectSelectableHiddenFolders("", folders);
    return folders.sort((left, right) => left.localeCompare(right));
  }

  async updateApiBaseUrl(value: string): Promise<void> {
    if (
      this.hasAuthenticatedSession() ||
      this.getAuthReadiness().state === "pending_network"
    ) {
      throw new Error("Sign out before changing the API server.");
    }
    if (this.isDeviceLoginInProgress()) {
      throw new Error("Finish or cancel sign-in before changing the API server.");
    }
    if (this.hasConnectedRemoteVault()) {
      throw new Error("Disconnect the current vault before changing the API server.");
    }

    if (this.changingApiServer) {
      throw new Error(t("server.changeInProgress"));
    }

    // Keep login and competing changes out until the settings write has settled.
    this.changingApiServer = true;
    try {
      this.emitUiEvent({ type: "server-save-state-changed" });
      const normalized = parseApiBaseUrlInput(value, getDefaultApiBaseUrl());
      const health = await checkServerHealth(normalized);
      if (!health.ok) {
        throw new Error(health.message);
      }

      const changed = await this.settingsStore.updateApiBaseUrl(normalized);
      if (changed) {
        this.readinessCoordinator.connectionChanged("vault");
        this.updateService.clearCommunityPluginUpdateStatus();
        this.updateService.resetServerCompatibility();
        await this.updateService.restoreServerNotice();
        this.refreshUi();
      }
    } finally {
      this.changingApiServer = false;
      this.emitUiEvent({ type: "server-save-state-changed" });
    }
  }

  getSyncTokenForActiveRemoteVault(): Promise<SyncTokenResponse> {
    return this.application.getSyncTokenForActiveRemoteVault();
  }

  async beginDeviceLogin(): Promise<void> {
    if (this.changingApiServer) return;

    const previousToken = this.authManager.getAuthSessionToken();
    let loginStarted = false;

    try {
      loginStarted = await this.authManager.beginDeviceLogin();
    } finally {
      if (loginStarted) {
        if (previousToken !== this.authManager.getAuthSessionToken()) {
          this.readinessCoordinator.connectionChanged("authentication");
          this.remoteVaultManager.clearSession();
        }
        this.subscriptionService.clearSubscriptionStatus();
        this.clearSyncTokenState();
        await this.ensureAutoSyncState();
      }
    }
  }

  async signOutDevice(): Promise<void> {
    let result;
    try {
      await this.remoteVaultController.disconnectRemoteVault();
      result = await this.authManager.signOutDevice();
    } finally {
      this.subscriptionService.clearSubscriptionStatus();
      this.clearSyncTokenState();
      this.remoteVaultManager.clearSession();
      await this.sessionStore.saveStoredRemoteVaultKeySecret(null);
      await this.readinessCoordinator.resetSyncConnection();
      this.clearStorageIssue();
      this.refreshUi();
    }
    if (result === "clear_failed") {
      new Notice(t("auth.signOutFailed"));
    } else if (result === "local_only") {
      new Notice(t("auth.signedOutLocally"));
    }
  }

  private clearSyncTokenState(): void {
    this.application.clearSyncTokenState();
  }

  async createRemoteVaultFromPrompt(): Promise<void> {
    await this.remoteVaultController.createRemoteVaultFromPrompt();
  }

  async connectRemoteVaultFromPrompt(): Promise<void> {
    await this.remoteVaultController.connectRemoteVaultFromPrompt();
  }

  private async createVaultAccessContext() {
    const apiBaseUrl = this.getApiBaseUrl();
    const token = this.authManager.getAuthSessionToken();
    const isCurrentAccount = () => this.getApiBaseUrl() === apiBaseUrl && this.authManager.getAuthSessionToken() === token;
    const user = await new AuthClient(defaultHttpClient, "synch-obsidian-plugin").getAuthenticatedUser(apiBaseUrl, token);
    if (!isCurrentAccount()) throw new Error(t("sharing.accountChanged"));
    if (!user) throw new Error("Sign in before managing vault access.");
    const manager = new SharingManager(new SharingClient(defaultHttpClient, apiBaseUrl, token), user.userId, new ObsidianKeyReceiverStore(this.plugin));
    return { manager, isCurrentAccount };
  }

  async openVaultSharing(): Promise<void> {
    try {
      const { manager, isCurrentAccount } = await this.createVaultAccessContext();
      const apiBaseUrl = manager.client.apiBaseUrl;
      new SharingModal(this.plugin.app, manager, () => this.remoteVaultManager.getActiveSession(), isCurrentAccount, () => {
        const url = new URL("/organizations", apiBaseUrl);
        const organizationId = this.vaultSettingsService.getOrganizationId();
        if (organizationId) url.searchParams.set("organizationId", organizationId);
        url.searchParams.set("lang", getSynchLocale());
        openExternalUrl(url.toString());
      }).open();
    } catch (error) { this.notifyError(error, "error.vaultConnection"); }
  }

  async changeVaultPassword(): Promise<void> {
    const vaultId = this.remoteVaultManager.getActiveSession()?.summary.vaultId ?? this.connectedVaultId();
    if (!vaultId) {
      return;
    }

    try {
      const apiBaseUrl = this.getApiBaseUrl();
      const token = this.authManager.getAuthSessionToken();
      const { manager, isCurrentAccount } = await this.createVaultAccessContext();
      const remoteVaultClient = new RemoteVaultClient(defaultHttpClient);

      const changed = await openChangeVaultPasswordModal(
        this.plugin.app,
        async ({ currentPassword, newPassword, confirmPassword }) => {
          if (!isCurrentAccount()) {
            throw new Error(t("sharing.accountChanged"));
          }

          const bootstrap = await remoteVaultClient.getRemoteVaultBootstrap(
            apiBaseUrl,
            token,
            vaultId,
          );
          const wrapper = bootstrap.wrappers.find(
            (candidate) =>
              candidate.kind === "password" &&
              candidate.userId === manager.userId &&
              candidate.keyVersion === bootstrap.vault.activeKeyVersion &&
              candidate.revokedAt === null,
          );
          if (!wrapper) {
            throw new Error(t("vault.noPasswordWrapper"));
          }

          let key: Uint8Array;
          try {
            key = await unwrapRemoteVaultKeyWithPassword(currentPassword, wrapper.envelope, {
              vaultId,
              userId: manager.userId,
            });
          } catch (error) {
            if (
              (error instanceof DOMException && error.name === "OperationError") ||
              (error instanceof Error && error.name === "VaultPasswordError")
            ) {
              throw new IncorrectCurrentPasswordError();
            }
            throw error;
          }

          try {
            await manager.changePassword(vaultId, key, newPassword, confirmPassword);
          } finally {
            key.fill(0);
          }
        },
      );

      if (changed) {
        new Notice(t("vault.passwordChanged"));
      }
    } catch (error) {
      this.notifyError(error, "error.vaultPasswordChange");
    }
  }

  openRemoteVaultManagementPage(): void {
    this.remoteVaultController.openRemoteVaultManagementPage();
  }

  async disconnectRemoteVault(): Promise<void> {
    await this.remoteVaultController.disconnectRemoteVault();
    this.clearStorageIssue();
  }

  async openVersionHistoryPane(): Promise<void> {
    await this.versionHistoryController.openPane();
  }

  async ensureVersionHistoryPane(): Promise<void> {
    await this.versionHistoryController.ensurePane();
  }

  async openConflictPane(): Promise<void> {
    await this.conflictController.openPane();
  }

  getConflictCount(): number {
    return this.conflictController.getConflictCount();
  }

  refreshConflictCount(): number {
    return this.conflictController.refreshConflictCount();
  }

  refreshConflictViews(paths?: readonly string[]): void {
    this.conflictController.refreshViews(paths);
  }

  // `SynchConflictView` talks to the plugin through this surface; the conflict
  // controller already implements it, so these stay thin delegations.

  async listConflicts(): Promise<SynchConflictFile[]> {
    return await this.conflictController.listConflicts();
  }

  async previewConflict(
    copyPath: string,
  ): Promise<ConflictPreview> {
    return await this.conflictController.previewConflict(copyPath);
  }

  async resolveConflict(copyPath: string, action: ConflictAction, preview: ConflictSnapshot): Promise<void> {
    await this.conflictController.resolveConflict(copyPath, action, preview);
  }

  hideConflict(copyPath: string): void {
    this.conflictController.hideConflict(copyPath);
  }

  async listActiveFileVersions(
    before: SynchEntryVersionCursor | null,
    limit: number,
    source: HistoryRequestSource,
  ): Promise<VersionHistoryViewState> {
    return await this.versionHistoryController.listActiveFileVersions(before, limit, source);
  }

  async previewActiveFileVersion(versionId: string): Promise<SynchVersionPreview> {
    return await this.versionHistoryController.previewActiveFileVersion(versionId);
  }

  async restoreActiveFileVersion(versionId: string): Promise<void> {
    return await this.versionHistoryController.restoreActiveFileVersion(versionId);
  }

  async listDeletedFiles(
    before: SynchDeletedFileCursor | null,
    limit: number,
  ): Promise<SynchDeletedFilesPage> {
    return await this.versionHistoryController.listDeletedFiles(before, limit);
  }

  async listBlockedSyncFiles(): Promise<SynchBlockedSyncFile[]> {
    return await this.syncController.listBlockedSyncFiles();
  }

  async previewDeletedFile(
    entryId: string,
    fallbackPath: string,
  ): Promise<SynchVersionPreview> {
    return await this.versionHistoryController.previewDeletedFile(
      entryId,
      fallbackPath,
    );
  }

  async restoreDeletedFiles(
    files: SynchDeletedFile[],
  ): Promise<SynchDeletedFilesRestoreResult> {
    return await this.versionHistoryController.restoreDeletedFiles(files);
  }

  async purgeDeletedFiles(
    files: SynchDeletedFile[],
  ): Promise<SynchDeletedFilesPurgeResult> {
    const session = this.remoteVaultManager.getActiveSession();
    const result = await this.versionHistoryController.purgeDeletedFiles(files);
    if (result.purged > 0 && session === this.remoteVaultManager.getActiveSession()) {
      await this.refreshPausedStorage(true);
    }
    return result;
  }

  finishVersionHistoryStartup(): void {
    this.versionHistoryController.updateStoreAvailability("unavailable");
  }

  refreshVersionHistoryViews(): void {
    this.versionHistoryController.refreshViews();
  }

  refreshVisibleVersionHistoryViews(): void {
    this.versionHistoryController.refreshVisibleViewsIfNeeded();
  }

  private refreshUi(): void {
    if (!this.application.signal.aborted) this.deps.refreshUi();
  }

  private emitUiEvent(event: SynchUiEvent): void {
    if (this.application.signal.aborted) return;
    if (this.deps.emitUiEvent) {
      this.deps.emitUiEvent(event);
      return;
    }

    this.refreshUi();
  }

  private buildSyncConflictNoticeFragment(
    text: string,
    hideNotice?: () => void,
  ): string | DocumentFragment {
    if (typeof createFragment !== "function") {
      return text;
    }

    return createFragment((fragment) => {
      const container = fragment.createDiv({ cls: "synch-conflict-notice" });
      container.createDiv({ cls: "synch-conflict-notice-message", text });
      const actions = container.createDiv({ cls: "synch-conflict-notice-actions" });
      const button = actions.createEl("button", {
        cls: "mod-cta synch-conflict-notice-button",
        text: t("conflict.openPane"),
        attr: { type: "button" },
      });
      button.addEventListener("click", () => {
        hideNotice?.();
        void this.openConflictPane();
      });
    });
  }

  private notifyError(error: unknown, contextKey: SynchErrorContextKey): void {
    new Notice(formatSynchErrorNotice(error, contextKey));
  }

  private cancelStorageRecheck(): void {
    if (this.storageRecheck !== undefined) {
      window.clearTimeout(this.storageRecheck);
      this.storageRecheck = undefined;
    }
  }

  private async refreshPausedStorage(afterPurge = false): Promise<void> {
    const vaultId = this.connectedVaultId();
    if (!this.storageIssue || !vaultId || this.isSyncEnabled()) return;
    const signal = this.readinessCoordinator.connectionSignal;
    const token = this.authManager.getAuthSessionToken();
    const apiBaseUrl = this.getApiBaseUrl();
    // A purge, retry, or vault switch supersedes any earlier snapshot request.
    this.cancelStorageRecheck();
    const issue = { status: this.storageIssue.status };
    this.storageIssue = issue;
    const client = new RemoteVaultClient(defaultHttpClient);
    const status = await client.readStorageStatus(apiBaseUrl, token, vaultId).catch(() => null);
    if (signal.aborted || this.storageIssue !== issue || this.isSyncEnabled() ||
        vaultId !== this.connectedVaultId() || token !== this.authManager.getAuthSessionToken() ||
        apiBaseUrl !== this.getApiBaseUrl()) return;
    issue.status = status;
    if (afterPurge && (!status || resolveStorageDisplayState(status) === "needs_more_storage")) {
      this.storageRecheck = window.setTimeout(() => {
        this.storageRecheck = undefined;
        if (!signal.aborted && vaultId === this.connectedVaultId()) void this.refreshPausedStorage();
      }, STORAGE_RECHECK_DELAY_MS);
    }
    this.emitUiEvent({ type: "storage-status-changed" });
  }

  private clearStorageIssue(): void {
    if (!this.storageIssue) return;
    this.cancelStorageRecheck();
    this.storageIssue = null;
    this.emitUiEvent({ type: "storage-status-changed" });
  }

  private async updateSyncFileRules(changes: FileRuleUpdate): Promise<void> {
    await this.syncController.rules.update(async ({ invalidate }) => {
      const changed = await this.settingsStore.updateFileRules(
        changes, this.configDir(), invalidate,
      );
      if (!changed) return "unchanged";
      if (this.isSyncEnabled()) return "changed";
      this.syncController.stopAutoSyncAndMarkPaused();
      return "paused";
    });
  }

  private async updateVaultConfigSyncRules(
    nextRules: Partial<VaultConfigSyncRules>,
  ): Promise<void> {
    const changed = await this.settingsStore.updateVaultConfigSyncRules(nextRules);
    if (!changed) {
      return;
    }

    if (!this.isSyncEnabled()) {
      this.syncController.stopAutoSyncAndMarkPaused();
      return;
    }

    await this.syncController.rules.reconcile();
  }

  private async collectSelectableHiddenFolders(
    folder: string,
    result: string[],
  ): Promise<void> {
    let listed: { folders: string[] };
    try {
      listed = await this.plugin.app.vault.adapter.list(folder);
    } catch {
      return;
    }

    for (const child of listed.folders) {
      const normalized = normalizeVaultPath(child);
      if (
        !normalized ||
        isReservedSyncPath(normalized, this.configDir())
      ) {
        continue;
      }

      if (normalized.split("/").some((segment) => segment.startsWith("."))) {
        result.push(normalized);
      }

      await this.collectSelectableHiddenFolders(normalized, result);
    }
  }

  private configDir(): string {
    return this.plugin.app.vault.configDir;
  }
}

function getErrorContextKeyForPhase(
  phase: SyncFailurePhase,
): SynchErrorContextKey {
  switch (phase) {
    case "store_initialization":
      return "error.localSyncStoreInitialization";
    case "auto_sync_initialization":
      return "error.autoSyncInitialization";
    case "auto_sync_resume":
      return "error.autoSyncResume";
    case "reconcile":
    case "sync_event_handling":
      return "error.syncEventHandling";
    case "file_rule_update":
      return "error.syncFileRuleUpdate";
    case "local_state_reset":
      return "error.localSyncStateReset";
    case "hidden_folder_scan":
      return "error.hiddenFolderScan";
    case "auto_sync":
      return "error.autoSync";
  }
}
