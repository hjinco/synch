import { Notice } from "obsidian";

import type { AuthReadiness } from "@synch/sync-client/auth";
import { t, type SynchErrorContextKey } from "../i18n";
import { isOfflineLikeError } from "@synch/sync-client/http";
import {
  type RemoteVaultManager,
  isRemoteVaultUnavailableError,
  type RemoteVaultUnavailableError,
} from "@synch/sync-client/remote";

import type { SyncController } from "./sync-controller";
import type { SynchUiEvent } from "../ui/ui-events";
import type { SynchPluginSessionStore } from "./session-store";

export interface SynchReadinessCoordinatorDeps {
  syncController: SyncController;
  remoteVaultManager: RemoteVaultManager;
  sessionStore: SynchPluginSessionStore;
  signal: AbortSignal;
  waitForStartup: () => Promise<boolean>;
  isPluginUpdateRequired: () => boolean;
  refreshAuthReadiness: () => Promise<AuthReadiness>;
  isSyncEnabled: () => boolean;
  clearSyncTokenState: () => void;
  notifyError: (error: unknown, contextKey: SynchErrorContextKey) => void;
  emitUiEvent: (event: SynchUiEvent) => void;
  onStoreReady: () => void;
}

class ConnectionReadiness {
  readonly lifetime = new AbortController();
  storeReady = false;
  preparation?: Promise<boolean>;
  resume?: Promise<void>;
}

export class SynchReadinessCoordinator {
  private connection = new ConnectionReadiness();
  // Every connection uses the same device database. Only local opens and
  // resets need to finish in order. Network requests may complete independently.
  private storeChanges = Promise.resolve();

  constructor(private readonly deps: SynchReadinessCoordinatorDeps) {
    deps.signal.addEventListener("abort", () => this.connection.lifetime.abort(), { once: true });
  }

  get connectionSignal(): AbortSignal {
    return this.connection.lifetime.signal;
  }

  connectionChanged(change: "vault" | "authentication"): void {
    this.connection.lifetime.abort();
    this.deps.syncController.stopAutoSyncAndMarkNotReady();
    if (change === "authentication") this.deps.syncController.restartVaultEvents();
    else this.deps.syncController.discardVaultEvents();
    this.connection = new ConnectionReadiness();
    if (this.deps.signal.aborted) this.connection.lifetime.abort();
  }

  ensureAutoSyncState(): Promise<void> {
    return this.runWhenReady(() => this.deps.syncController.ensureAutoSyncState());
  }

  queueAutoSyncResume(): void {
    const connection = this.connection;
    // Coming online after an offline launch must also scan edits made before
    // the store opened. Later foreground events only need to resume transport.
    const resume = connection.storeReady
      ? () => this.deps.syncController.resumeAutoSync()
      : () => this.deps.syncController.ensureAutoSyncState();
    connection.resume ??= this.runWhenReady(resume)
      .catch((error) => {
        if (!connection.lifetime.signal.aborted) this.notifyUnlessOffline(error, "error.autoSyncResume");
      })
      .finally(() => { connection.resume = undefined; });
  }

  async initializeSyncStoreForActiveRemoteVault(): Promise<void> {
    await this.prepareStore(this.connection);
  }

  private changeStore<T>(work: () => Promise<T>): Promise<T> {
    const result = this.storeChanges.then(work);
    this.storeChanges = result.then(() => {}, () => {});
    return result;
  }

  async resetSyncConnection(): Promise<void> {
    try {
      this.deps.sessionStore.setStoredRemoteVaultId(null);
      await this.changeStore(() => this.deps.syncController.resetLocalSyncState());
    } catch (error) {
      void this.deps.syncController.recordSyncError(error, "local_state_reset");
      this.deps.notifyError(error, "error.localSyncStateReset");
      this.deps.syncController.stopAutoSyncAndMarkNotReady();
    }
  }

  notifyUnlessOffline(
    error: unknown,
    contextKey: SynchErrorContextKey,
  ): void {
    if (isRemoteVaultUnavailableError(error)) {
      void this.disconnectUnavailableRemoteVault(error);
      return;
    }

    if (isOfflineLikeError(error)) {
      this.deps.syncController.markOffline();
      return;
    }

    this.deps.syncController.markAttentionNeeded();
    this.deps.notifyError(error, contextKey);
  }

  async disconnectUnavailableRemoteVault(
    error: RemoteVaultUnavailableError,
  ): Promise<void> {
    const manager = this.deps.remoteVaultManager;
    const vaultId = manager.getRemoteVaultId() ?? this.deps.sessionStore.getStoredRemoteVaultId();
    if (vaultId !== error.remoteVaultId || !manager.hasConnectedRemoteVault()) return;

    this.deps.syncController.stopAutoSyncAndMarkNotReady();
    this.deps.clearSyncTokenState();
    await Promise.all([
      manager.disconnectRemoteVault({ notify: false }),
      this.resetSyncConnection(),
    ]);

    const message =
      error.reason === "not_found"
        ? t("vault.remoteRemoved")
        : t("vault.remoteAccessUnavailable");
    new Notice(message);
  }

  async runWhenReady(
    startAutoSync: () => Promise<void>,
  ): Promise<void> {
    const connection = this.connection;
    const { signal } = connection.lifetime;
    if (!await this.deps.waitForStartup() || signal.aborted) return;
    if (this.deps.isPluginUpdateRequired()) {
      this.deps.syncController.stopAutoSyncAndMarkNotReady();
      return;
    }

    const authReadiness = await this.deps.refreshAuthReadiness();
    if (signal.aborted) return;

    if (authReadiness.state === "pending_network") {
      this.deps.syncController.markOffline();
      return;
    }

    if (authReadiness.state !== "verified") {
      if (!this.deps.isSyncEnabled()) {
        this.deps.syncController.stopAutoSyncAndMarkPaused();
        return;
      }

      this.deps.syncController.stopAutoSyncAndMarkNotReady();
      return;
    }

    let hasActiveRemoteVaultStore = false;
    try {
      hasActiveRemoteVaultStore = await this.prepareStore(connection);
    } catch (error) {
      if (!signal.aborted) this.notifyUnlessOffline(error, "error.vaultRestore");
      return;
    }

    if (signal.aborted) return;
    if (!hasActiveRemoteVaultStore) {
      this.deps.syncController.stopAutoSyncAndMarkNotReady();
      return;
    }

    if (!this.deps.isSyncEnabled()) {
      this.deps.syncController.stopAutoSyncAndMarkPaused();
      return;
    }

    await startAutoSync();
  }

  private prepareStore(connection: ConnectionReadiness): Promise<boolean> {
    if (connection.storeReady) return Promise.resolve(true);
    connection.preparation ??= this.restoreAndOpenStore(connection.lifetime.signal)
      .then((ready) => {
        connection.storeReady = ready;
        return ready;
      })
      .finally(() => { connection.preparation = undefined; });
    return connection.preparation;
  }

  private async restoreAndOpenStore(signal: AbortSignal): Promise<boolean> {
    const { remoteVaultManager, syncController, sessionStore } = this.deps;
    if (signal.aborted) return false;
    try {
      await remoteVaultManager.restoreStoredSessionIfNeeded(signal);
    } catch (error) {
      if (signal.aborted) return false;
      if (!isRemoteVaultUnavailableError(error)) throw error;
      await this.disconnectUnavailableRemoteVault(error);
      return false;
    }
    const vaultId = remoteVaultManager.getRemoteVaultId();
    if (signal.aborted || !vaultId) return false;

    return this.changeStore(async () => {
      if (signal.aborted) return false;
      await syncController.initializeStore(vaultId, signal);
      if (signal.aborted) return false;
      sessionStore.setStoredRemoteVaultId(vaultId);
      await syncController.activateVaultEvents(signal);
      if (signal.aborted) return false;
      this.deps.emitUiEvent({ type: "file-size-blocked-changed" });
      this.deps.onStoreReady();
      return true;
    });
  }
}
