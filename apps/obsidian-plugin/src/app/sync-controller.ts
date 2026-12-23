import { Notice, type Plugin } from "obsidian";

import {
  isOffline as detectOffline,
  isOfflineLikeError,
  type OfflineDetector,
} from "@synch/sync-client/http";
import {
  isRemoteVaultUnavailableError,
  type RemoteVaultUnavailableError,
} from "@synch/sync-client/remote";

import type {
  SyncDiagnosticErrorClassification,
  SyncDiagnostics,
  SyncFailurePhase,
} from "@synch/sync-runtime/diagnostics";

import {
  getUserVisibleSyncDisplayPercent,
  isSyncPausedError,
  type DeletedEntryPageCursor,
  type EntryVersion,
  type EntryVersionPageCursor,
  type PresenceSelection,
  type SyncBlockedSyncFile,
  type SyncDeletedEntriesPage,
  type SyncDeletedEntriesPurgeResult,
  type SyncDeletedEntriesRestoreResult,
  type SyncEntryVersionPreview,
  type SyncEntryVersionsPage,
  type SyncHistory,
  type SyncStorageStatus,
  type UserVisibleSyncProgress,
  type UserVisibleSyncState,
} from "@synch/sync-runtime";

import {
  clearDexieSyncStore,
  createDexieSyncStore,
  readDexieSyncStoreConnection,
} from "../adapters/dexie-store";
import type { SyncConnection } from "@synch/sync-runtime/store";

import { VaultEventReadiness } from "../adapters/startup-vault-changes";
import { createObsidianSyncRuntime, type ObsidianSyncRuntimeDeps } from "../adapters/sync-runtime";
import type { PresenceRelay } from "../ui/presence/presence-relay";
import type { SynchPluginUpdateService } from "./update-service";

const SYNC_CONFLICT_NOTICE_TIMEOUT_MS = 10_000;

export interface SyncControllerDeps {
  plugin: Plugin;
  runtime: Pick<
    ObsidianSyncRuntimeDeps,
    | "getApiBaseUrl"
    | "getSyncToken"
    | "invalidateSyncToken"
    | "getRemoteVaultKey"
    | "immutableRuleSnapshots"
    | "getSyncFileRules"
    | "getConflictPolicy"
    | "getVaultConfigSyncRules"
    | "getSyncIntervalMs"
    | "hasActiveRemoteVaultSession"
    | "transport"
  >;
  hasConnectedRemoteVault: () => boolean;
  hasAuthenticatedSession: () => boolean;
  diagnostics: SyncDiagnostics;
  notifyError: (error: unknown, phase: SyncFailurePhase) => void;
  notify?: (message: string | DocumentFragment, timeout?: number) => { hide(): void } | void;
  formatSyncConflictNotice?: (
    event: {
      op: "upsert" | "delete";
      reason?: "local_pending_mutation" | "remote_path_collision";
      originalPath: string;
      conflictPath: string | null;
    },
    hideNotice?: () => void,
  ) => string | DocumentFragment;
  formatRollbackDetectedNotice?: (event: {
    entryId: string;
    path: string | null;
    localRevision: number;
    remoteRevision: number;
  }) => string;
  onSyncStatusChange?: () => void;
  onStorageStatusChange?: () => void;
  onBlockedSyncFilesChange?: () => void;
  onStorageQuotaExceeded?: () => void | Promise<void>;
  compatibility: Pick<
    SynchPluginUpdateService,
    "confirmServer" | "isSyncBlocked" | "getSyncBlockedMessage" | "handleCompatibilityError"
  >;
  onSyncPaused?: () => void | Promise<void>;
  onRemoteVaultUnavailable?: (error: RemoteVaultUnavailableError) => void | Promise<void>;
  isOffline?: OfflineDetector;
}

export class SyncController {
  private syncStatus: UserVisibleSyncState = "not_ready";
  private reconcileCount = 0;
  private syncProgress: UserVisibleSyncProgress = {
    completedEntries: 0,
    totalEntries: 0,
  };
  private readonly vaultEvents: VaultEventReadiness;
  private readonly syncRuntime: ReturnType<typeof createObsidianSyncRuntime>;
  private storageStatus: SyncStorageStatus | null = null;
  private presenceRelay: PresenceRelay | null = null;
  private serverPaused = false;

  constructor(private readonly deps: SyncControllerDeps) {
    this.vaultEvents = new VaultEventReadiness(deps.plugin);
    this.syncRuntime = createObsidianSyncRuntime({
      vaultEvents: this.vaultEvents,
      plugin: deps.plugin,
      ...deps.runtime,
      diagnostics: deps.diagnostics,
      canSync: () =>
        !this.serverPaused &&
        !deps.compatibility.isSyncBlocked() &&
        this.hasAuthenticatedVaultSession(),
      onServerConfirmed: (base, protocol) => deps.compatibility.confirmServer(base, protocol),
      onSyncError: (error, phase) => this.handleSyncError(error, phase),
      notifySyncConflict: (event) => this.notifySyncConflict(event),
      notifyRollbackDetected: (event) => this.notifyRollbackDetected(event),
      setSyncProgress: (progress) => this.setSyncProgress(progress),
      setSyncStatus: (status) => this.setSyncStatus(status),
      onReconcileStatusChange: (reconciling) => this.setReconcileStatus(reconciling),
      setStorageStatus: (status) => this.setStorageStatus(status),
      onPresenceUpdated: (update) => {
        this.presenceRelay?.onUpdated(update);
      },
      onPresenceCleared: (presenceId) => {
        this.presenceRelay?.onCleared(presenceId);
      },
      onPresenceAvailabilityChanged: (enabled) => {
        this.presenceRelay?.onAvailabilityChanged(enabled);
      },
      onPresenceSessionReset: () => {
        this.presenceRelay?.onReset();
      },
      onBlockedSyncFilesChange: deps.onBlockedSyncFilesChange,
      onPendingChange: () => {
        if (this.syncStatus === "up_to_date") this.setSyncStatus("pending");
      },
      onStorageQuotaExceeded: deps.onStorageQuotaExceeded,
      onRemoteVaultUnavailable: async (error) => {
        await this.handleRemoteVaultUnavailable(error);
      },
      isOffline: deps.isOffline,
    });
  }

  async readStoredConnection(): Promise<SyncConnection | null> {
    return await readDexieSyncStoreConnection(this.deps.plugin);
  }

  async initializeStore(remoteVaultId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.syncRuntime.closeStore();
      if (signal.aborted) return;
      const store = await createDexieSyncStore(this.deps.plugin);
      await this.syncRuntime.attachVault(store, remoteVaultId, signal);
    } catch (error) {
      if (signal.aborted) return;
      this.setSyncStatus("attention_needed");
      await this.handleSyncError(error, "store_initialization");
      throw error;
    }
  }

  async stop(): Promise<void> {
    await this.syncRuntime.dispose();
  }

  hasInFlightSync(): boolean {
    return this.syncRuntime.hasInFlightSync();
  }

  queueQuitInFlightSyncWait(
    tasks: { addPromise: (promise: Promise<unknown>) => void },
    timeoutMs: number,
  ): void {
    if (!this.hasInFlightSync()) {
      return;
    }

    tasks.addPromise(this.waitForInFlightSync(timeoutMs));
  }

  async waitForInFlightSync(timeoutMs: number): Promise<void> {
    let timeout: number | undefined;
    try {
      await Promise.race([
        this.syncRuntime.drain().catch(() => undefined),
        new Promise<void>((resolve) => {
          timeout = window.setTimeout(() => resolve(), timeoutMs);
        }),
      ]);
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async readLocalVaultId(): Promise<string> {
    return await this.syncRuntime.readLocalVaultId();
  }

  private hasAuthenticatedVaultSession(): boolean {
    return this.deps.runtime.hasActiveRemoteVaultSession() && this.deps.hasAuthenticatedSession();
  }

  async detachLocalVaultFromServer(): Promise<void> {
    if (!this.hasAuthenticatedVaultSession()) {
      return;
    }

    await this.syncRuntime.detachLocalVaultFromServer();
  }

  stopAutoSyncAndMarkNotReady(): void {
    this.serverPaused = false;
    this.syncRuntime.stopAutoSync();
    this.setSyncProgress({
      completedEntries: 0,
      totalEntries: 0,
    });
    this.setSyncStatus("not_ready");
  }

  stopAutoSyncAndMarkPaused(): void {
    this.syncRuntime.stopAutoSync("auto-sync");
    this.setSyncStatus("paused");
  }

  async resetLocalSyncState(): Promise<void> {
    this.serverPaused = false;
    this.syncRuntime.stopAutoSync();
    try {
      await this.syncRuntime.closeStore();
    } catch {
      // Continue clearing persisted sync state even if flushing the old store fails.
    }
    await clearDexieSyncStore(this.deps.plugin);
    this.setSyncProgress({
      completedEntries: 0,
      totalEntries: 0,
    });
    this.setSyncStatus("not_ready");
  }

  getSyncState(): UserVisibleSyncState | "server_paused" {
    if (this.serverPaused) return "server_paused";
    return this.reconcileCount > 0 ? "reconciling" : this.syncStatus;
  }

  getSyncPercent(): number {
    return getUserVisibleSyncDisplayPercent(this.syncStatus, this.syncProgress);
  }

  getSyncProgress(): UserVisibleSyncProgress {
    return this.syncProgress;
  }

  getStorageStatus(): SyncStorageStatus | null {
    return this.storageStatus;
  }

  hasStore(): boolean {
    return this.syncRuntime.hasStore();
  }

  watchStorageStatus(): void {
    this.syncRuntime.setStorageStatusWatching(true);
  }

  unwatchStorageStatus(): void {
    this.syncRuntime.setStorageStatusWatching(false);
  }

  setPresenceRelay(relay: PresenceRelay | null): void {
    this.presenceRelay = relay;
  }

  setPresenceWatch(entryIds: string[] | null): void {
    this.syncRuntime.presence.setPresenceWatch(entryIds);
  }

  getPresenceEntryIds(paths: readonly string[]): Promise<Array<string | null>> {
    return this.syncRuntime.presence.getPresenceEntryIds(paths);
  }

  getPresencePath(entryId: string): Promise<string | null> {
    return this.syncRuntime.presence.getPresencePath(entryId);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.syncRuntime.presence.updatePresence(entryId, selection);
  }

  clearPresence(): void {
    this.syncRuntime.presence.clearPresence();
  }

  async ensureAutoSyncState(): Promise<void> {
    this.serverPaused = false;
    if (!this.hasAuthenticatedVaultSession()) {
      this.syncRuntime.stopAutoSync();
      if (this.shouldShowOfflineBeforeReady()) {
        this.setSyncStatus("offline");
        return;
      }

      this.setSyncProgress({
        completedEntries: 0,
        totalEntries: 0,
      });
      this.setSyncStatus("not_ready");
      return;
    }

    await this.syncRuntime.startAutoSync();
  }

  async resumeAutoSync(): Promise<void> {
    this.serverPaused = false;
    if (!this.hasAuthenticatedVaultSession()) {
      if (this.shouldShowOfflineBeforeReady()) this.setSyncStatus("offline");
      return;
    }
    if (!this.syncRuntime.hasStore()) return this.ensureAutoSyncState();
    await this.syncRuntime.resumeAutoSync();
  }

  activateVaultEvents(signal: AbortSignal): Promise<void> {
    return this.vaultEvents.activate(signal);
  }

  restartVaultEvents(): void {
    this.vaultEvents.restart();
  }

  suspendVaultEvents(): void {
    this.vaultEvents.suspend();
  }

  discardVaultEvents(): void {
    this.vaultEvents.discard();
  }

  registerVaultEvents(): void {
    this.syncRuntime.registerVaultEvents();
  }

  async syncNow(): Promise<void> {
    await this.syncRuntime.syncNow();
  }

  updateDeviceFileRules(save: (onChange: () => void) => Promise<boolean>): Promise<void> {
    return this.syncRuntime.updateDeviceFileRules(save);
  }

  reconcileAfterFileRuleChange(): Promise<void> {
    return this.syncRuntime.reconcileAfterFileRuleChange();
  }

  markOffline(): void {
    this.setSyncStatus("offline");
  }

  markAttentionNeeded(): void {
    this.setSyncStatus("attention_needed");
  }

  async listBlockedSyncFiles(): Promise<SyncBlockedSyncFile[]> {
    if (!this.hasAuthenticatedVaultSession()) {
      return [];
    }

    return await this.syncRuntime.listBlockedSyncFiles();
  }

  listEntryVersionsForPath(
    path: string,
    before: EntryVersionPageCursor | null,
    limit: number,
  ): Promise<SyncEntryVersionsPage | null> {
    return this.withHistory("viewing version history", (history) =>
      history.listEntryVersionsForPath(path, before, limit),
    );
  }

  previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    return this.withHistory("previewing version history", (history) =>
      history.previewEntryVersionForPath(path, version),
    );
  }

  restoreEntryVersionForPath(path: string, version: EntryVersion): Promise<void> {
    return this.withHistory("restoring version history", (history) =>
      history.restoreEntryVersionForPath(path, version),
    );
  }

  listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return this.withHistory("viewing deleted files", (history) =>
      history.listDeletedEntries(before, limit),
    );
  }

  restoreDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return this.withHistory("restoring deleted files", (history) =>
      history.restoreDeletedEntries(entries),
    );
  }

  purgeDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return this.withHistory("purging deleted files", (history) =>
      history.purgeDeletedEntries(entries),
    );
  }

  previewDeletedEntry(entryId: string, fallbackPath: string): Promise<SyncEntryVersionPreview> {
    return this.withHistory("previewing deleted files", (history) =>
      history.previewDeletedEntry(entryId, fallbackPath),
    );
  }

  private async withHistory<T>(
    action: string,
    request: (history: SyncHistory) => Promise<T>,
  ): Promise<T> {
    if (!this.hasAuthenticatedVaultSession()) {
      throw new Error(`Connect and sign in before ${action}.`);
    }
    const { compatibility } = this.deps;
    if (compatibility.isSyncBlocked()) {
      throw new Error(compatibility.getSyncBlockedMessage());
    }
    try {
      return await request(this.syncRuntime.history);
    } catch (error) {
      // Paused history uses an isolated socket that bypasses onSyncError.
      if (!compatibility.handleCompatibilityError(error)) throw error;
      throw Object.assign(new Error(compatibility.getSyncBlockedMessage()), { cause: error });
    }
  }

  private setSyncStatus(status: UserVisibleSyncState): void {
    if (this.serverPaused && status !== "paused") return;
    if (this.syncStatus === status) {
      return;
    }

    this.syncStatus = status;
    this.deps.onSyncStatusChange?.();
  }

  private setReconcileStatus(reconciling: boolean): void {
    const previousIsReconciling = this.reconcileCount > 0;
    this.reconcileCount = Math.max(0, this.reconcileCount + (reconciling ? 1 : -1));
    if (previousIsReconciling === this.reconcileCount > 0) {
      return;
    }

    this.deps.onSyncStatusChange?.();
  }

  recordSyncError(
    error: unknown,
    phase: SyncFailurePhase,
    classification: SyncDiagnosticErrorClassification = "unexpected",
  ): void {
    this.deps.diagnostics.recordError({
      phase,
      classification,
      error,
    });
  }

  async handleStartupTokenError(error: unknown): Promise<void> {
    // Transient failures and 401s can retry through the normal transport.
    if (isSyncPausedError(error) || isRemoteVaultUnavailableError(error)) {
      await this.handleSyncError(error, "auto_sync_initialization");
    }
  }

  private async handleSyncError(error: unknown, phase: SyncFailurePhase): Promise<void> {
    if (this.deps.compatibility.handleCompatibilityError(error)) return;
    if (isSyncPausedError(error)) {
      if (this.serverPaused) return;
      this.serverPaused = true;
      this.recordSyncError(error, phase);
      const wasAlreadyPaused = this.syncStatus === "paused";
      this.stopAutoSyncAndMarkPaused();
      if (wasAlreadyPaused) {
        this.deps.onSyncStatusChange?.();
      }
      this.deps.notifyError(error, phase);
      await this.deps.onSyncPaused?.();
      return;
    }
    if (this.serverPaused) return;
    if (isRemoteVaultUnavailableError(error)) {
      this.recordSyncError(error, phase, "remote_vault_unavailable");
      await this.handleRemoteVaultUnavailable(error);
      return;
    }
    if (isOfflineLikeError(error, this.deps.isOffline)) {
      this.recordSyncError(error, phase, "offline");
      this.setSyncStatus("offline");
      return;
    }
    this.recordSyncError(error, phase);
    this.setSyncStatus("attention_needed");
    this.deps.notifyError(error, phase);
  }

  private setSyncProgress(progress: UserVisibleSyncProgress | null): void {
    if (!progress) {
      return;
    }

    const normalized = {
      ...progress,
      completedEntries: Math.max(0, progress.completedEntries),
      totalEntries: Math.max(0, progress.totalEntries),
    };

    if (
      this.syncProgress?.completedEntries === normalized?.completedEntries &&
      this.syncProgress?.totalEntries === normalized?.totalEntries &&
      this.syncProgress?.totalKnown === normalized.totalKnown &&
      this.syncProgress?.direction === normalized.direction
    ) {
      return;
    }

    this.syncProgress = normalized;
    this.deps.onSyncStatusChange?.();
  }

  private setStorageStatus(status: SyncStorageStatus | null): void {
    if (
      this.storageStatus?.storageUsedBytes === status?.storageUsedBytes &&
      this.storageStatus?.storageLimitBytes === status?.storageLimitBytes
    ) {
      return;
    }

    this.storageStatus = status;
    this.deps.onStorageStatusChange?.();
  }

  private notify(message: string | DocumentFragment, timeout?: number): { hide(): void } | void {
    if (this.deps.notify) {
      return this.deps.notify(message, timeout);
    }

    return new Notice(message, timeout);
  }

  private async handleRemoteVaultUnavailable(error: RemoteVaultUnavailableError): Promise<void> {
    this.deps.diagnostics.record({
      type: "remote_vault_unavailable",
      reason: error.reason === "not_found" ? "not_found" : "access_denied",
    });
    this.stopAutoSyncAndMarkNotReady();
    await this.deps.onRemoteVaultUnavailable?.(error);
  }

  private notifySyncConflict(event: {
    op: "upsert" | "delete";
    reason?: "local_pending_mutation" | "remote_path_collision";
    originalPath: string;
    conflictPath: string | null;
  }): void {
    let notice: { hide(): void } | null = null;
    const message = this.deps.formatSyncConflictNotice?.(event, () => {
      notice?.hide();
    });
    if (message) {
      notice = this.notify(message, SYNC_CONFLICT_NOTICE_TIMEOUT_MS) ?? null;
    }
  }

  private notifyRollbackDetected(event: {
    entryId: string;
    path: string | null;
    localRevision: number;
    remoteRevision: number;
  }): void {
    this.deps.diagnostics.record({
      type: "rollback_rejected",
      localRevision: event.localRevision,
      remoteRevision: event.remoteRevision,
    });
    const message = this.deps.formatRollbackDetectedNotice?.(event);
    if (message) {
      this.notify(message);
    }
  }

  private shouldShowOfflineBeforeReady(): boolean {
    return (
      this.deps.hasAuthenticatedSession() &&
      this.deps.hasConnectedRemoteVault() &&
      (this.syncStatus === "offline" || detectOffline(this.deps.isOffline))
    );
  }
}
