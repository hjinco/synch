import { AuthClient, AuthManager, type AuthManagerDeps } from "@synch/sync-client/auth";
import {
  RemoteVaultClient,
  RemoteVaultManager,
  SyncAccessClient,
  SyncTokenManager,
  isRemoteVaultUnavailableError,
  type RemoteVaultManagerDeps,
  type SyncTokenResponse,
} from "@synch/sync-client/remote";
import { normalizeSyncFileRules, type SyncFileRules } from "@synch/sync-runtime/rules";
import type { Plugin } from "obsidian";
import { captureTrace } from "@synch/sync-runtime/trace";

import { ObsidianAuthSessionTokenStore } from "../adapters/auth-session-storage";
import { SynchPluginDataStore } from "../adapters/plugin-data";
import { setSynchLanguagePreference } from "../i18n";
import { SynchSettingsStore } from "../settings/store";
import { SynchPluginUpdateService } from "./update-service";
import { recoverReplacements } from "../adapters/replacements";
import { defaultSyncTransport, type ObsidianSyncTransport } from "../adapters/sync-runtime";
import { SynchReadinessCoordinator, type SynchReadinessCoordinatorDeps } from "./readiness-coordinator";
import { SynchPluginSessionStore } from "./session-store";
import { SynchStartupCoordinator } from "./startup-coordinator";
import { SyncController, type SyncControllerDeps } from "./sync-controller";

export interface SyncApplicationDeps extends Pick<SynchReadinessCoordinatorDeps,
  "onStoreReady" | "notifyError" | "emitUiEvent"
> {
  plugin: Plugin;
  transport?: ObsidianSyncTransport;
  captureRecoveryFailure?: () => (() => void) | undefined;
  auth: Pick<AuthManagerDeps, "getLocale" | "deviceLoginReturnUri" | "openExternalUrl" | "notify">;
  vault: Pick<RemoteVaultManagerDeps, "getCachedVaultName" | "notify">;
  sync: Omit<SyncControllerDeps,
    "plugin" | "runtime" | "hasAuthenticatedSession" | "hasConnectedRemoteVault" | "onRemoteVaultUnavailable"
    | "compatibility" | "notify"
  >;
  notify: (message: string | DocumentFragment, timeout?: number) => { hide(): void };
  pauseRequested: () => boolean;
  refreshUi: () => void;
  onVaultChanged: () => void;
  onVaultUnavailable: () => void;
  onStop: () => void;
}

/** One plugin lifetime. The host supplies Obsidian services and UI callbacks.
 * Store attachment, event replay, authentication and transport share this lifetime. */
export class ObsidianSyncApplication {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private readonly pluginData: SynchPluginDataStore;
  readonly settings: SynchSettingsStore;
  readonly updates: SynchPluginUpdateService;
  readonly sessionStore: SynchPluginSessionStore;
  readonly auth: AuthManager;
  readonly vault: RemoteVaultManager;
  private readonly tokens: SyncTokenManager;
  readonly sync: SyncController;
  readonly readiness: SynchReadinessCoordinator;
  readonly startup: SynchStartupCoordinator;

  constructor(private readonly deps: SyncApplicationDeps) {
    const transport = deps.transport ?? defaultSyncTransport;
    this.pluginData = new SynchPluginDataStore(deps.plugin);
    this.settings = new SynchSettingsStore(this.pluginData);
    const getApiBaseUrl = () => this.settings.getSnapshot().apiBaseUrl;
    this.updates = new SynchPluginUpdateService({
      getApiBaseUrl,
      getPluginVersion: () => deps.plugin.manifest.version,
      refreshUi: deps.refreshUi,
      onSyncBlocked: () => {
        if (this.updates.getServerCompatibilityStatus().state === "update_required") {
          this.sync.suspendVaultEvents();
        }
        this.sync.stopAutoSyncAndMarkNotReady();
      },
      notify: deps.notify,
    });
    this.sessionStore = new SynchPluginSessionStore({
      plugin: deps.plugin,
      refreshUi: deps.refreshUi,
    });
    this.auth = new AuthManager({
      ...deps.auth,
      sessionTokenStore: new ObsidianAuthSessionTokenStore(deps.plugin),
      getApiBaseUrl,
      authClient: new AuthClient(transport.httpClient, "synch-obsidian-plugin"),
      refreshUi: deps.refreshUi,
      isOffline: deps.sync.isOffline,
    });
    this.vault = new RemoteVaultManager({
      ...deps.vault,
      getApiBaseUrl,
      getAuthSessionToken: () => this.auth.getAuthSessionToken(),
      hasAuthenticatedSession: () => this.auth.hasAuthenticatedSession(),
      getStoredRemoteVaultId: () => this.sessionStore.getStoredRemoteVaultId(),
      getStoredRemoteVaultKeySecret: () => this.sessionStore.getStoredRemoteVaultKeySecret(),
      saveStoredRemoteVaultKeySecret: async (vault) => {
        this.readiness.connectionChanged("vault");
        deps.onVaultChanged();
        this.clearSyncTokenState();
        if (vault === null) this.updates.clearServerBlock();
        await this.sessionStore.saveStoredRemoteVaultKeySecret(vault);
      },
      refreshUi: deps.refreshUi,
      remoteVaultClient: new RemoteVaultClient(transport.httpClient),
    });
    this.tokens = new SyncTokenManager({
      getApiBaseUrl,
      getAuthSessionToken: () => this.auth.getAuthSessionToken(),
      getRemoteVaultId: () => this.connectedVaultId(),
      getLocalVaultId: () => this.sync.readLocalVaultId(),
      syncAccessClient: new SyncAccessClient(transport.httpClient),
    });
    this.sync = new SyncController({
      ...deps.sync,
      plugin: deps.plugin,
      compatibility: this.updates,
      notify: deps.notify,
      runtime: {
        transport,
        access: {
          getApiBaseUrl,
          getSyncToken: () => this.getSyncTokenForActiveRemoteVault(),
          invalidateSyncToken: () => this.clearSyncTokenState(),
        },
        rules: {
          getSyncFileRules: () => this.getSyncFileRules(),
          getVaultConfigSyncRules: () => this.settings.getSnapshot().vaultConfigSync,
          getConflictPolicy: () => this.settings.getSnapshot().conflictPolicy,
          immutableRuleSnapshots: true,
        },
        session: {
          getSyncIntervalMs: () => this.settings.getSnapshot().syncIntervalMs,
          getRemoteVaultKey: () => {
            const session = this.vault.getActiveSession();
            if (!session) throw new Error("Vault session is not loaded.");
            return session.remoteVaultKey;
          },
          hasActiveRemoteVaultSession: () => this.vault.getActiveSession() !== null,
        },
      },
      hasConnectedRemoteVault: () => this.vault.hasConnectedRemoteVault(),
      hasAuthenticatedSession: () => this.hasAuthenticatedSession(),
      onRemoteVaultUnavailable: async error => {
        deps.onVaultUnavailable();
        await this.readiness.disconnectUnavailableRemoteVault(error);
      },
    });
    this.readiness = new SynchReadinessCoordinator({
      syncController: this.sync,
      remoteVaultManager: this.vault,
      sessionStore: this.sessionStore,
      signal: this.signal,
      onStoreReady: deps.onStoreReady,
      waitForStartup: () => this.startup.waitForStartup(),
      isSyncBlocked: () => this.updates.isSyncBlocked(),
      refreshAuthReadiness: () => this.auth.refreshReadiness(),
      isSyncEnabled: () => this.isSyncEnabled(),
      clearSyncTokenState: () => this.clearSyncTokenState(),
      notifyError: deps.notifyError,
      notify: deps.notify,
      emitUiEvent: deps.emitUiEvent,
    });
    this.startup = new SynchStartupCoordinator({
      signal: this.signal,
      auth: this.auth,
      tokens: this.tokens,
      sync: this.sync,
      readiness: this.readiness,
      canStartSync: () => this.isSyncEnabled() && this.vault.hasConnectedRemoteVault()
        && !this.updates.isSyncBlocked(),
      notifyError: error => deps.notifyError(error, "error.vaultRestore"),
      refreshUi: deps.refreshUi,
    });
  }

  async initialize(layoutReady: Promise<void>): Promise<void> {
    // Captured files must be available even on an offline or signed-out launch.
    const failed = this.deps.captureRecoveryFailure?.();
    try {
      await recoverReplacements(this.deps.plugin.app);
    } catch (error) {
      failed?.();
      this.deps.notifyError(error, "error.vaultRestore");
    }
    const sink = captureTrace(this.deps.sync.diagnostics);
    try {
      await this.openLocalState(layoutReady);
    } catch (error) {
      try { sink?.issue("store_initialization", "unexpected"); }
      catch { /* Report the original startup failure. */ }
      throw error;
    }
  }

  private async openLocalState(layoutReady: Promise<void>) {
    await this.pluginData.initialize();
    await this.sessionStore.migrateLegacySecrets();
    await this.sessionStore.loadStoredRemoteVaultKeySecret();
    try {
      this.settings.initialize();
    } catch (error) {
      this.deps.notifyError(error, "error.pluginSettingsInitialization");
    }
    setSynchLanguagePreference(this.settings.getSnapshot().language);
    await this.updates.restoreServerNotice();
    const connection = await this.sync.readStoredConnection();
    this.sessionStore.setStoredRemoteVaultId(connection?.remoteVaultId ?? null);
    if (!this.vault.hasConnectedRemoteVault()) this.sync.discardVaultEvents();
    this.startup.start(layoutReady, connection?.localVaultId);
  }

  registerVaultEvents(): void {
    if (!this.signal.aborted && !this.updates.isSyncBlocked()) this.sync.registerVaultEvents();
  }

  isSyncEnabled(): boolean {
    return !this.deps.pauseRequested() && this.settings.getSnapshot().syncEnabled;
  }

  private cachedFileRules?: { source: SyncFileRules; configDir: string; normalized: SyncFileRules };

  getSyncFileRules(): SyncFileRules {
    const source = this.settings.getSnapshot().fileRules;
    const configDir = this.deps.plugin.app.vault.configDir;
    if (this.cachedFileRules?.source !== source || this.cachedFileRules.configDir !== configDir) {
      this.cachedFileRules = { source, configDir, normalized: normalizeSyncFileRules(source, configDir) };
    }
    return this.cachedFileRules.normalized;
  }

  async syncNow(): Promise<void> {
    if (this.updates.clearServerBlock()) {
      this.deps.refreshUi();
      await this.readiness.ensureAutoSyncState();
      return;
    }
    await this.readiness.runWhenReady(() => this.sync.syncNow());
  }

  hasAuthenticatedSession(): boolean {
    return !this.startup.isPending && this.auth.hasAuthenticatedSession();
  }

  connectedVaultId(): string | null {
    if (!this.vault.hasConnectedRemoteVault()) return null;
    return this.vault.getRemoteVaultId() ?? this.sessionStore.getStoredRemoteVaultId();
  }

  clearSyncTokenState(): void {
    this.tokens.clear();
  }

  async getSyncTokenForActiveRemoteVault(): Promise<SyncTokenResponse> {
    const signal = this.readiness.connectionSignal;
    try {
      const token = await this.tokens.getTokenForActiveRemoteVault();
      if (!signal.aborted) return token;
    } catch (error) {
      if (!signal.aborted) {
        if (isRemoteVaultUnavailableError(error)) {
          await this.readiness.disconnectUnavailableRemoteVault(error);
        }
        throw error;
      }
    }
    throw new DOMException("The vault connection changed.", "AbortError");
  }

  stop(): Promise<void> {
    this.lifetime.abort();
    setSynchLanguagePreference("auto");
    this.deps.onStop();
    this.updates.resetServerCompatibility();
    this.sync.suspendVaultEvents();
    return this.sync.stop();
  }
}
