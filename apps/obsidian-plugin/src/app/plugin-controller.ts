import {
  normalizeSyncFileRules,
  normalizeVaultPath,
  type SyncFileRules,
  type SyncConflictPolicy,
  type VaultConfigSyncRules,
  isReservedSyncPath,
} from "@synch/sync-runtime/rules";
import { ObsidianKeyReceiverStore } from "../adapters/key-receiver-storage";
import { checkServerHealth } from "../adapters/server-health";
import { hasExistingVaultFiles } from "../adapters/local-vault-content";
import { getDefaultApiBaseUrl, parseApiBaseUrlInput } from "../config";
import type { SetupUriProtocolParams } from "../setup-uri/codec";
import { ExportSetupModal } from "../ui/setup-uri/export-setup-modal";
import { ImportSetupModal, type ImportedSetupResult } from "../ui/setup-uri/import-setup-modal";
import { SharingModal } from "../ui/sharing/sharing-modal";
import { DeletedFilesModal } from "../ui/settings/modals";
import { SyncLogsModal } from "../ui/settings/sync-logs-modal";
import type { PresenceSelection, UserVisibleSyncProgress } from "@synch/sync-runtime";
import { Notice, type Plugin, TFolder } from "obsidian";

import { SynchReadinessCoordinator } from "./readiness-coordinator";
import { SynchStartupCoordinator } from "./startup-coordinator";
import { SynchPluginSessionStore } from "./session-store";
import { SynchVaultSettingsService } from "./vault-settings-service";
import { SynchSubscriptionService } from "./subscription-service";
import { SynchPluginUpdateService } from "./update-service";
import { defaultHttpClient } from "../adapters/http";
import {
  openExternalUrl,
  SYNCH_DEVICE_LOGIN_RETURN_URI,
} from "../adapters/external-browser";
import { AuthClient, AuthManager, type AuthReadiness } from "@synch/sync-client/auth";
import {
  RemoteVaultClient,
  SharingClient,
  SharingManager,
  SyncAccessClient,
  type SyncTokenResponse,
  SyncTokenManager,
  isRemoteVaultUnavailableError,
  RemoteVaultManager,
} from "@synch/sync-client/remote";

import { getSynchLocale, t, type SynchErrorContextKey } from "../i18n";
import { formatSynchErrorNotice } from "./status/error-notices";
import { formatAuthNotice, formatAuthStatusLabel } from "./status/auth-status-label";
import {
  formatRemoteVaultNotice,
  formatRemoteVaultStatusLabel,
} from "./status/remote-vault-status-label";

import { ObsidianAuthSessionTokenStore } from "../adapters/auth-session-storage";
import { SynchPluginDataStore } from "../adapters/plugin-data";
import type { SynchSettingsController } from "../ui/settings/controller";
import { SynchSettingsStore } from "../settings/store";
import { SynchRemoteVaultController } from "../ui/remote-vault/remote-vault-controller";
import { ConnectVaultFlow } from "../ui/remote-vault/connect-vault-flow";
import { openConfirmModal } from "../ui/modals/confirm-modal";
import { SynchVersionHistoryController } from "../ui/version-history/version-history-controller";
import { SynchConflictController } from "../ui/conflicts/conflict-controller";
import type { ConflictAction } from "../ui/conflicts/conflict-files";
import type { ConflictPreview } from "../ui/conflicts/conflict-preview";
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
  SynchSyncLogs,
  SynchSyncState,
  SynchVersionPreview,
} from "../ui/contracts";

import { ObsidianSyncDiagnostics } from "../adapters/sync-diagnostics";
import { recoverReplacements } from "../adapters/replacements";
import type { SyncFailurePhase } from "@synch/sync-runtime/diagnostics";

import { SyncController } from "./sync-controller";
import type { PresenceRelay } from "../ui/presence/presence-relay";

import { getStorageDisplayState as resolveStorageDisplayState } from "../adapters/storage-warning";

export interface SynchPluginControllerDeps {
  plugin: Plugin;
  refreshUi: () => void;
  emitUiEvent?: (event: SynchUiEvent) => void;
}

export class SynchPluginController implements SynchSettingsController {
  private readonly lifetime = new AbortController();
  private readonly plugin = this.deps.plugin;
  private readonly diagnostics = new ObsidianSyncDiagnostics(this.plugin);
  private readonly pluginDataStore = new SynchPluginDataStore(this.plugin);
  private readonly settingsStore = new SynchSettingsStore(this.pluginDataStore);
  private needsMoreStorage = false;
  private pendingSetupImport: ImportedSetupResult | null = null;
  private pendingConnectionRetry: Promise<void> | null = null;
  private readonly sessionStore = new SynchPluginSessionStore({
    plugin: this.plugin,
    refreshUi: () => {
      this.refreshUi();
    },
  });
  private readonly updateService = new SynchPluginUpdateService({
    getApiBaseUrl: () => this.getApiBaseUrl(),
    getPluginVersion: () => this.plugin.manifest.version,
    refreshUi: () => {
      this.refreshUi();
    },
    onSyncBlocked: () => {
      if (this.getServerCompatibilityStatus().state === "update_required") {
        this.syncController.suspendVaultEvents();
      }
      this.syncController.stopAutoSyncAndMarkNotReady();
    },
    notify: (message, timeout) => new Notice(message, timeout),
  });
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
  private readonly authManager = new AuthManager({
    sessionTokenStore: new ObsidianAuthSessionTokenStore(this.plugin),
    getApiBaseUrl: () => this.getApiBaseUrl(),
    authClient: new AuthClient(defaultHttpClient, "synch-obsidian-plugin"),
    refreshUi: () => {
      this.refreshUi();
    },
    getLocale: () => getSynchLocale(),
    deviceLoginReturnUri: SYNCH_DEVICE_LOGIN_RETURN_URI,
    openExternalUrl: (url) =>
      openExternalUrl(url, { redirectLocalhost: true }),
    notify: (event) => {
      new Notice(
        formatAuthNotice(event, this.authManager.getAuthStatus()),
      );
    },
  });
  private readonly remoteVaultManager = new RemoteVaultManager({
    getApiBaseUrl: () => this.getApiBaseUrl(),
    getAuthSessionToken: () => this.authManager.getAuthSessionToken(),
    hasAuthenticatedSession: () => this.authManager.hasAuthenticatedSession(),
    getStoredRemoteVaultId: () => this.sessionStore.getStoredRemoteVaultId(),
    getCachedVaultName: () => this.vaultSettingsService.getVaultName(),
    getStoredRemoteVaultKeySecret: () =>
      this.sessionStore.getStoredRemoteVaultKeySecret(),
    saveStoredRemoteVaultKeySecret: async (vault) => {
      this.readinessCoordinator.connectionChanged("vault");
      this.vaultSettingsService.clear();
      this.subscriptionService.clearSubscriptionStatus();
      this.clearSyncTokenState();
      if (vault === null) this.updateService.clearServerBlock();
      await this.sessionStore.saveStoredRemoteVaultKeySecret(vault);
    },
    refreshUi: () => {
      this.refreshUi();
    },
    notify: (event) => {
      new Notice(formatRemoteVaultNotice(event));
    },
    remoteVaultClient: new RemoteVaultClient(defaultHttpClient),
  });
  private readonly syncTokenManager = new SyncTokenManager({
    getApiBaseUrl: () => this.getApiBaseUrl(),
    getAuthSessionToken: () => this.authManager.getAuthSessionToken(),
    getRemoteVaultId: () => this.connectedVaultId(),
    getLocalVaultId: async () => await this.syncController.readLocalVaultId(),
    syncAccessClient: new SyncAccessClient(defaultHttpClient),
  });
  private readonly syncController = new SyncController({
    plugin: this.plugin,
    runtime: {
      getApiBaseUrl: () => this.getApiBaseUrl(),
      getSyncToken: async () => await this.getSyncTokenForActiveRemoteVault(),
      invalidateSyncToken: () => {
        this.clearSyncTokenState();
      },
      getRemoteVaultKey: () => this.getActiveRemoteVaultKey(),
      immutableRuleSnapshots: true,
      getSyncFileRules: () => this.getSyncFileRules(),
      getVaultConfigSyncRules: () => this.getVaultConfigSyncRules(),
      getSyncIntervalMs: () => this.getSyncIntervalMs(),
      getConflictPolicy: () => this.getConflictPolicy(),
      hasActiveRemoteVaultSession: () => this.hasActiveRemoteVaultSession(),
    },
    hasConnectedRemoteVault: () => this.hasConnectedRemoteVault(),
    hasAuthenticatedSession: () => this.hasAuthenticatedSession(),
    diagnostics: this.diagnostics,
    notifyError: (error, phase) => {
      this.notifyError(error, getErrorContextKeyForPhase(phase));
    },
    notify: (message, timeout) => {
      new Notice(message, timeout);
    },
    formatSyncConflictNotice: (event) => {
      if (event.reason === "remote_path_collision" && event.conflictPath) {
        return t("sync.pathCollision", { path: event.conflictPath });
      }

      if (event.op === "upsert" && event.conflictPath) {
        return t("sync.conflictLocalSaved", { path: event.conflictPath });
      }

      return t("sync.conflictRemoteKept", { path: event.originalPath });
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
    compatibility: this.updateService,
    onSyncPaused: () => this.pauseAfterSyncError(),
    onStorageQuotaExceeded: async () => {
      this.needsMoreStorage = true;
      await this.pauseAfterSyncError();
      this.emitUiEvent({ type: "storage-status-changed" });
      new Notice(t("storage.quotaExceeded"));
    },
    onRemoteVaultUnavailable: async (error) => {
      this.clearStorageIssue();
      await this.clearPendingInitialSync();
      await this.readinessCoordinator.disconnectUnavailableRemoteVault(error);
    },
  });
  private readonly readinessCoordinator = new SynchReadinessCoordinator({
    syncController: this.syncController,
    remoteVaultManager: this.remoteVaultManager,
    sessionStore: this.sessionStore,
    signal: this.lifetime.signal,
    onStoreReady: () => this.versionHistoryController.updateStoreAvailability("ready"),
    waitForStartup: () => this.waitForStartup(),
    isSyncBlocked: () => this.updateService.isSyncBlocked(),
    refreshAuthReadiness: async () => await this.authManager.refreshReadiness(),
    isSyncEnabled: () => this.isSyncEnabled(),
    clearSyncTokenState: () => {
      this.clearSyncTokenState();
    },
    notifyError: (error, contextKey) => {
      this.notifyError(error, contextKey);
    },
    emitUiEvent: (event) => {
      this.emitUiEvent(event);
    },
  });
  private readonly startup = new SynchStartupCoordinator({
    signal: this.lifetime.signal,
    auth: this.authManager,
    tokens: this.syncTokenManager,
    sync: this.syncController,
    readiness: this.readinessCoordinator,
    canStartSync: () => this.isSyncEnabled() && this.hasConnectedRemoteVault() && !this.updateService.isSyncBlocked(),
    notifyError: (error) => this.notifyError(error, "error.vaultRestore"),
    refreshUi: () => this.refreshUi(),
  });
  private readonly versionHistoryController = new SynchVersionHistoryController({
    plugin: this.plugin,
    syncController: this.syncController,
    isSyncEnabled: () => this.isSyncEnabled(),
    getSyncFileRules: () => this.getSyncFileRules(),
    hasAuthenticatedSession: () => this.hasAuthenticatedSession(),
    hasConnectedRemoteVault: () => this.hasConnectedRemoteVault(),
    refreshUi: () => this.refreshUi(),
  });
  private readonly conflictController = new SynchConflictController({ plugin: this.plugin });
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
    pauseSyncForInitialSetup: async () => {
      await this.pauseSyncForInitialSetup();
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
    void this.diagnostics.initialize();
    // A captured file must be available even on an offline or signed-out
    // launch. The runtime retries failed recovery before scanning.
    try {
      await recoverReplacements(this.plugin.app);
    } catch (error) {
      this.notifyError(error, "error.vaultRestore");
    }
    await this.pluginDataStore.initialize();
    await this.sessionStore.migrateLegacySecrets();
    await this.sessionStore.loadStoredRemoteVaultKeySecret();
    this.initializeSettings();
    await this.updateService.restoreServerNotice();
    const storedConnection = await this.syncController.readStoredConnection();
    this.sessionStore.setStoredRemoteVaultId(storedConnection?.remoteVaultId ?? null);
    if (!this.hasConnectedRemoteVault()) this.syncController.discardVaultEvents();
    this.startup.start(layoutReady, storedConnection?.localVaultId);
  }

  /** Vault operations need the loaded file index and initial authentication. */
  waitForStartup(): Promise<boolean> {
    return this.startup.waitForStartup();
  }

  async stop(): Promise<void> {
    this.lifetime.abort();
    this.clearPendingSetupImport();
    this.vaultSettingsService.clear();
    this.subscriptionService.clearSubscriptionStatus();
    this.updateService.resetServerCompatibility();
    this.syncController.suspendVaultEvents();
    await this.diagnostics.close(this.syncController.stop());
  }

  queueQuitInFlightSyncWait(
    tasks: { addPromise: (promise: Promise<unknown>) => void },
    timeoutMs: number,
  ): void {
    this.syncController.queueQuitInFlightSyncWait(tasks, timeoutMs);
  }

  registerVaultEvents(): void {
    if (this.updateService.isSyncBlocked()) {
      return;
    }

    this.syncController.registerVaultEvents();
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

  async retryCommunityPluginUpdateCheck(): Promise<void> {
    await this.updateService.retryCommunityPluginUpdateCheck();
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
    return !this.startup.isPending && this.authManager.hasAuthenticatedSession();
  }

  isDeviceLoginInProgress(): boolean {
    return this.authManager.isDeviceLoginInProgress();
  }

  cancelDeviceLogin(): void {
    this.clearPendingSetupImport();
    this.authManager.cancelDeviceLogin();
  }

  getRemoteVaultName(): string | null {
    const session = this.remoteVaultManager.getActiveSession();
    return this.vaultSettingsService.getVaultName() ?? session?.summary.vaultName ?? null;
  }

  getRemoteVaultStatusLabel(): string {
    return formatRemoteVaultStatusLabel(
      this.remoteVaultManager.getRemoteVaultStatus(),
    );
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
    new Notice(name ? t("vault.loaded", { label: name }) : this.getRemoteVaultStatusLabel());
  }

  private connectedVaultId(): string | null {
    if (!this.hasConnectedRemoteVault()) return null;
    return this.remoteVaultManager.getRemoteVaultId() ?? this.sessionStore.getStoredRemoteVaultId();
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

  getSyncLogs(): SynchSyncLogs {
    return this.diagnostics.getSnapshot();
  }

  clearSyncLogs(): Promise<void> {
    return this.diagnostics.clear();
  }

  subscribeSyncLogs(listener: () => void): () => void {
    return this.diagnostics.subscribe(listener);
  }

  openSyncLogs(): void {
    new SyncLogsModal(this.plugin.app, {
      getSyncLogs: () => this.getSyncLogs(),
      clearSyncLogs: () => this.clearSyncLogs(),
      subscribeSyncLogs: (listener) => this.subscribeSyncLogs(listener),
    }).open();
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
    return !this.pauseRequested && this.settingsStore.getSnapshot().syncEnabled;
  }

  isPendingInitialSync(): boolean {
    return this.settingsStore.getSnapshot().pendingInitialSync && !this.isSyncEnabled();
  }

  hasUnsavedPause(): boolean {
    return this.pauseRequested && this.settingsStore.getSnapshot().syncEnabled;
  }

  private async pauseSyncForInitialSetup(): Promise<void> {
    this.syncEnabledRequest += 1;
    this.pauseRequested = true;
    this.syncController.stopAutoSyncAndMarkPaused();
    try {
      await this.settingsStore.updateSyncActivation({
        syncEnabled: false,
        pendingInitialSync: true,
      });
    } finally {
      this.refreshUi();
    }
  }

  private async clearPendingInitialSync(): Promise<void> {
    try {
      await this.settingsStore.updatePendingInitialSync(false);
    } catch {
      // Do not block disconnect or sign-out if saving settings fails.
    }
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

    const changed = await this.settingsStore.updateSyncActivation({
      syncEnabled: true,
      pendingInitialSync: false,
    });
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

  async syncNow(): Promise<void> {
    if (this.updateService.clearServerBlock()) {
      this.refreshUi();
      await this.ensureAutoSyncState();
      return;
    }
    await this.readinessCoordinator.runWhenReady(() => this.syncController.syncNow());
  }

  getStorageStatus(): SynchStorageStatus | null {
    return this.syncController.getStorageStatus();
  }

  getStorageDisplayState(): SynchStorageDisplayState {
    return resolveStorageDisplayState(
      this.syncController.getStorageStatus(),
      this.needsMoreStorage,
    );
  }

  getApiBaseUrl(): string {
    return this.settingsStore.getSnapshot().apiBaseUrl;
  }

  watchStorageStatus(): void {
    this.syncController.watchStorageStatus();
  }

  unwatchStorageStatus(): void {
    this.syncController.unwatchStorageStatus();
  }

  async getPresenceEntryIds(paths: readonly string[]): Promise<Array<string | null>> {
    try {
      return await this.syncController.getPresenceEntryIds(paths);
    } catch {
      return paths.map(() => null);
    }
  }

  async getPresencePath(entryId: string): Promise<string | null> {
    try {
      return await this.syncController.getPresencePath(entryId);
    } catch {
      return null;
    }
  }

  setPresenceRelay(relay: PresenceRelay | null): void {
    this.syncController.setPresenceRelay(relay);
  }

  setPresenceWatch(entryIds: string[] | null): void {
    this.syncController.setPresenceWatch(entryIds);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.syncController.updatePresence(entryId, selection);
  }

  clearPresence(): void {
    this.syncController.clearPresence();
  }

  private cachedFileRules?: { source: SyncFileRules; configDir: string; normalized: SyncFileRules };

  getSyncFileRules(): SyncFileRules {
    const source = this.settingsStore.getSnapshot().fileRules;
    const configDir = this.configDir();
    if (this.cachedFileRules?.source !== source || this.cachedFileRules.configDir !== configDir) {
      this.cachedFileRules = { source, configDir, normalized: normalizeSyncFileRules(source, configDir) };
    }
    return this.cachedFileRules.normalized;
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

  async updateExcludedFolders(paths: string[]): Promise<void> {
    await this.updateSyncFileRules({
      excludedFolders: paths,
    });
  }

  async updateExcludedPatterns(patterns: string[]): Promise<void> {
    await this.updateSyncFileRules({
      excludedPatterns: patterns,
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
  }

  async getSyncTokenForActiveRemoteVault(): Promise<SyncTokenResponse> {
    const signal = this.readinessCoordinator.connectionSignal;
    try {
      const token = await this.syncTokenManager.getTokenForActiveRemoteVault();
      if (!signal.aborted) return token;
    } catch (error) {
      if (!signal.aborted) {
        if (isRemoteVaultUnavailableError(error)) {
          await this.readinessCoordinator.disconnectUnavailableRemoteVault(error);
        }
        throw error;
      }
    }
    throw new DOMException("The vault connection changed.", "AbortError");
  }

  async beginDeviceLogin(): Promise<void> {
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
        if (this.hasAuthenticatedSession()) {
          await this.completePendingSetupImport();
        } else {
          this.clearPendingSetupImport();
        }
        await this.ensureAutoSyncState();
      }
    }
  }

  async signOutDevice(): Promise<void> {
    this.clearPendingSetupImport();
    let signedOutLocallyOnly = false;
    try {
      try {
        await this.remoteVaultController.disconnectRemoteVault();
      } finally {
        try {
          await this.authManager.signOutDevice();
        } catch {
          signedOutLocallyOnly = true;
        }
      }
    } finally {
      this.subscriptionService.clearSubscriptionStatus();
      this.clearSyncTokenState();
      this.remoteVaultManager.clearSession();
      await this.sessionStore.saveStoredRemoteVaultKeySecret(null);
      await this.clearPendingInitialSync();
      await this.readinessCoordinator.resetSyncConnection();
      this.clearStorageIssue();
      this.refreshUi();
    }
    if (signedOutLocallyOnly) {
      new Notice(t("auth.signedOutLocally"));
    }
  }

  private clearSyncTokenState(): void {
    this.syncTokenManager.clear();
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
      new SharingModal(
        this.plugin.app,
        manager,
        () => this.remoteVaultManager.getActiveSession(),
        isCurrentAccount,
        () => {
          const url = new URL("/organizations", apiBaseUrl);
          const organizationId = this.vaultSettingsService.getOrganizationId();
          if (organizationId) url.searchParams.set("organizationId", organizationId);
          url.searchParams.set("lang", getSynchLocale());
          openExternalUrl(url.toString());
        },
        (billingUrl, paused) => {
          if (billingUrl) {
            openExternalUrl(billingUrl);
            return;
          }
          if (paused) {
            this.openBillingManagementPage();
          } else {
            this.openUpgradePage();
          }
        },
      ).open();
    } catch (error) { this.notifyError(error, "error.vaultConnection"); }
  }

  async openExportDeviceSetup(): Promise<void> {
    if (!this.hasAuthenticatedSession() || !this.hasConnectedRemoteVault()) {
      new Notice(t("setupUri.exportUnavailable"));
      return;
    }

    const session = this.remoteVaultManager.getActiveSession();
    const vaultId = this.connectedVaultId();
    const storedKey = this.sessionStore.getStoredRemoteVaultKeySecret();
    const remoteVaultKey = session?.remoteVaultKey ?? storedKey?.remoteVaultKey;
    if (!vaultId || !remoteVaultKey) {
      new Notice(t("setupUri.exportUnavailable"));
      return;
    }

    const vaultName =
      this.vaultSettingsService.getVaultName() ??
      session?.summary.vaultName ??
      this.plugin.app.vault.getName() ??
      vaultId;

    new ExportSetupModal(this.plugin.app, {
      serverUrl: this.getApiBaseUrl(),
      vaultId,
      vaultName,
      remoteVaultKey,
    }).open();
  }

  async openImportSetupUri(initialInput?: string | SetupUriProtocolParams): Promise<void> {
    if (this.startup.isPending) {
      const ready = await this.waitForStartup();
      if (!ready) return;
    }

    if (this.hasAuthenticatedSession()) {
      new Notice(t("setupUri.importSignOutFirst"));
      return;
    }
    if (this.isDeviceLoginInProgress()) {
      new Notice(t("setupUri.importCancelLoginFirst"));
      return;
    }
    if (this.hasConnectedRemoteVault()) {
      new Notice(t("setupUri.importDisconnectFirst"));
      return;
    }

    new ImportSetupModal(this.plugin.app, {
      currentApiBaseUrl: this.getApiBaseUrl(),
      initialInput,
      onComplete: async (result) => {
        await this.updateApiBaseUrl(result.serverUrl);
        this.setPendingSetupImport(result);
        void this.beginDeviceLogin();
      },
    }).open();
  }

  private setPendingSetupImport(next: ImportedSetupResult): void {
    this.clearPendingSetupImport();
    this.pendingSetupImport = next;
  }

  private clearPendingSetupImport(): void {
    if (!this.pendingSetupImport) return;
    this.pendingSetupImport.remoteVaultKey.fill(0);
    this.pendingSetupImport = null;
  }

  private async completePendingSetupImport(): Promise<void> {
    const pending = this.pendingSetupImport;
    if (!pending) return;
    this.pendingSetupImport = null;

    try {
      if (this.hasConnectedRemoteVault() || pending.serverUrl !== this.getApiBaseUrl()) {
        return;
      }

      const authToken = this.authManager.getAuthSessionToken();
      let mergeConfirmed = false;
      if (await hasExistingVaultFiles(this.plugin.app)) {
        const context = await this.createVaultAccessContext();
        const flow = new ConnectVaultFlow({
          ...context,
          listLegacyVaults: () => this.remoteVaultManager.listRemoteVaults(),
          hasExistingFiles: () => hasExistingVaultFiles(this.plugin.app),
          bootstrap: (input, beforeActivate) => this.remoteVaultManager.bootstrapRemoteVault(input, beforeActivate),
        });
        const item = (await flow.list()).find(entry => entry.vault.id === pending.vaultId);
        if (!item) throw new Error(t("vault.remoteAccessUnavailable"));
        const blocked = await flow.blockingReason(item);
        if (blocked) throw new Error(blocked);
        mergeConfirmed = await openConfirmModal(this.plugin.app,
          t("vault.nonEmptyPersonalWarning"), t("vault.nonEmptyPersonalConfirm"));
        if (!mergeConfirmed) return;
        flow.assertCurrentAccount();
      }
      new Notice(t("setupUri.connectingVault", { name: pending.vaultName }));
      await this.remoteVaultManager.connectRemoteVaultWithKey(
        { vaultId: pending.vaultId, remoteVaultKey: pending.remoteVaultKey },
        async () => {
          if (this.hasConnectedRemoteVault()) {
            throw new Error("Disconnect the current vault before connecting another one.");
          }
          if (pending.serverUrl !== this.getApiBaseUrl() || authToken !== this.authManager.getAuthSessionToken()) {
            throw new Error(t("sharing.accountChanged"));
          }
          if (!mergeConfirmed && await hasExistingVaultFiles(this.plugin.app)) {
            throw new Error(t("vault.nonEmptyPersonalWarning"));
          }
          await this.pauseSyncForInitialSetup();
        },
      );
      await this.readinessCoordinator.initializeSyncStoreForActiveRemoteVault();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(t("setupUri.connectFailed", { message }));
    } finally {
      pending.remoteVaultKey.fill(0);
    }
  }

  openRemoteVaultManagementPage(): void {
    this.remoteVaultController.openRemoteVaultManagementPage();
  }

  async disconnectRemoteVault(): Promise<void> {
    await this.remoteVaultController.disconnectRemoteVault();
    await this.clearPendingInitialSync();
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

  async resolveConflict(copyPath: string, action: ConflictAction, preview: ConflictPreview): Promise<void> {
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
    return await this.versionHistoryController.purgeDeletedFiles(files);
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
    if (!this.lifetime.signal.aborted) this.deps.refreshUi();
  }

  private emitUiEvent(event: SynchUiEvent): void {
    if (this.lifetime.signal.aborted) return;
    if (this.deps.emitUiEvent) {
      this.deps.emitUiEvent(event);
      return;
    }

    this.refreshUi();
  }

  private notifyError(error: unknown, contextKey: SynchErrorContextKey): void {
    new Notice(formatSynchErrorNotice(error, contextKey));
  }

  private getActiveRemoteVaultKey(): Uint8Array {
    const session = this.remoteVaultManager.getActiveSession();
    if (!session) {
      throw new Error("Vault session is not loaded.");
    }

    return session.remoteVaultKey;
  }

  private initializeSettings(): void {
    try {
      this.settingsStore.initialize();
    } catch (error) {
      this.notifyError(error, "error.pluginSettingsInitialization");
    }
  }

  private clearStorageIssue(): void {
    if (!this.needsMoreStorage) {
      return;
    }

    this.needsMoreStorage = false;
    this.emitUiEvent({ type: "storage-status-changed" });
  }

  private async updateSyncFileRules(changes: Partial<SyncFileRules>): Promise<void> {
    await this.syncController.updateDeviceFileRules(async (onChange) => {
      const changed = await this.settingsStore.updateFileRules(
        changes, this.configDir(), onChange,
      );
      if (!changed) return false;
      if (this.isSyncEnabled()) return true;
      this.syncController.stopAutoSyncAndMarkPaused();
      return false;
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

    await this.syncController.reconcileAfterFileRuleChange();
  }

  private hasActiveRemoteVaultSession(): boolean {
    return this.remoteVaultManager.getActiveSession() !== null;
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
