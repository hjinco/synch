import type {
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntriesRestoreResult,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
} from "../history/contracts";
import { reapplyAllowedRemoteVaultConfig } from "../local/config/reapply";
import type { ReconcileOnceResult } from "../local/reconcile/reconcile";
import { listBlockedSyncFiles, type SyncBlockedSyncFile } from "../push/selection/file-size-blocked";
import type { PresenceSelection } from "../remote/presence";
import type { DeletedEntryPageCursor, EntryVersion, EntryVersionPageCursor } from "../remote/realtime/protocol";
import type { SyncStopScope } from "../scheduler/contracts";
import { getOrCreateStoredLocalVaultId } from "../store/connection";
import type { SyncStore } from "../store/ports";
import { createRuntime } from "./composition";
import type { SyncEngineDeps } from "./contracts";
export type { SyncEngineDeps } from "./contracts";

export class SyncEngine {
  private syncStore: SyncStore | null = null;
  private readonly runtime: ReturnType<typeof createRuntime>;
  private disposed = false;

  constructor(private readonly deps: SyncEngineDeps) {
    this.runtime = createRuntime(deps, {
      getStore: () => this.syncStore,
      requireStore: () => this.requireStore(),
      notifyLocalChange: () => this.notifyLocalChange(),
      reconcile: () => this.reconcileOnce(),
      hasPolledSources: () => this.hasPolledReconcileSources(),
    });
  }

  setStore(store: SyncStore): void {
    this.syncStore = store;
  }

  hasStore(): boolean {
    return this.syncStore !== null;
  }

  detachStore(): SyncStore | null {
    const store = this.syncStore;
    this.syncStore = null;
    return store;
  }

  async closeStore(): Promise<void> {
    const store = this.detachStore();
    await store?.close();
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.stopAutoSync();
    await this.runtime.dispose();
  }

  async readLocalVaultId(): Promise<string> {
    return (await this.requireStore().readSyncConnection())?.localVaultId ?? "";
  }

  async getEntryIdForPath(path: string): Promise<string | null> {
    return (await this.syncStore?.getEntryByPath(path))?.entryId ?? null;
  }

  async getPathForEntryId(entryId: string): Promise<string | null> {
    return (await this.syncStore?.getEntryById(entryId))?.path ?? null;
  }

  shouldSyncPath(path: string): boolean {
    return this.runtime.selection.includes(path);
  }

  async getOrCreateLocalVaultId(remoteVaultId: string): Promise<string> {
    return await getOrCreateStoredLocalVaultId(this.requireStore(), remoteVaultId);
  }

  async detachLocalVaultFromServer(): Promise<void> {
    this.runtime.loop.cancelIsolatedHistory();
    await this.runtime.loop.withRealtimeSession(async (session) => {
      await session.detachLocalVault();
    });
  }

  async startAutoSync(): Promise<boolean> {
    const started = await this.runtime.loop.start();
    this.runtime.polling.start();
    return started;
  }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.runtime.polling.stop();
    this.runtime.loop.stop(scope);
  }

  reconnectAutoSync(): void {
    this.runtime.loop.reconnectNow();
  }

  async resumeAutoSyncConnection(): Promise<void> {
    await this.runtime.loop.resumeConnection();
    this.runtime.polling.start();
  }

  hasPolledReconcileSources(): boolean {
    return (
      this.deps.getSyncFileRules().includedHiddenFolders.length > 0 ||
      this.deps.getVaultConfigSyncRules().enabled
    );
  }

  refreshHiddenFolderReconcileTimer(): void {
    if (this.hasPolledReconcileSources()) this.runtime.polling.start();
    else this.runtime.polling.stop();
  }

  registerVaultEvents(): void {
    this.deps.changeSource.start({
      eventRecorder: this.runtime.recorder,
      notifyLocalChange: () => this.notifyLocalChange(),
      // Record the destination while the old path still identifies the entry.
      // Recovery can then rebase the rename onto the installed remote revision.
      runLocalMutationWork: (work, operation) =>
        this.runtime.local.run(work, operation === "rename" ? "after" : "before"),
      hasActiveRemoteVaultSession: () => this.deps.hasActiveRemoteVaultSession(),
      onError: (error) => {
        void this.deps.onSyncError(error, "sync_event_handling");
      },
      onFileQueued: (event) => {
        this.deps.diagnostics.record({
          type: "local_file_queued",
          source: "event",
          ...event,
        });
      },
      onFileError: ({ error: _error, ...event }) => {
        this.deps.diagnostics.record({
          type: "file_sync_failed",
          direction: "local",
          ...event,
          reason: "queue_failed",
        });
      },
    });
  }

  notifyLocalChange(): void {
    this.deps.onLocalChangeQueued?.();
    this.runtime.loop.notifyLocalChange();
  }

  async syncNow(): Promise<boolean> {
    return await this.runtime.loop.syncNow();
  }

  async pullOnlyOnce(): Promise<void> {
    await this.runtime.loop.pullOnlyOnce();
  }

  async flushDebouncedPushAndWaitForInFlight(): Promise<void> {
    await this.waitForLocalMutationWork();
    this.runtime.loop.flushDebouncedPush();
    await this.runtime.loop.waitForInFlightDrain();
  }

  hasInFlightSyncWork(): boolean {
    return this.runtime.local.busy || this.runtime.loop.hasInFlightWork();
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.runtime.loop.subscriptions.setStorageStatusWatching(enabled);
  }

  setPresenceWatching(enabled: boolean): void {
    this.runtime.loop.subscriptions.setPresenceWatching(enabled);
  }

  setPresenceWatchEntryIds(entryIds: string[]): void {
    this.runtime.loop.subscriptions.setPresenceWatchEntryIds(entryIds);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.runtime.loop.subscriptions.updatePresence(entryId, selection);
  }

  clearPresence(): void {
    this.runtime.loop.subscriptions.clearPresence();
  }

  async reconcileOnce(): Promise<ReconcileOnceResult> {
    this.deps.onReconcileStatusChange?.(true);
    try {
      return await this.runtime.local.run(() =>
        this.runtime.selection.scan((assertCurrent) => this.runtime.reconcile.reconcileOnce(assertCurrent)));
    } finally {
      this.deps.onReconcileStatusChange?.(false);
    }
  }

  invalidateDeviceFileRules(): void {
    this.runtime.selection.invalidate();
  }

  async reapplyAllowedRemoteVaultConfig(): Promise<number> {
    return await this.runtime.local.run(async () => {
      return await reapplyAllowedRemoteVaultConfig({
        store: this.requireStore(),
        rules: this.deps.getVaultConfigSyncRules(),
        configDir: this.deps.getConfigDir(),
        vaultWriter: this.runtime.vaultAdapter,
        eventGate: this.runtime.eventGate,
        blobClient: this.runtime.blobs,
        getSyncToken: () => this.deps.getSyncToken(),
        getRemoteVaultKey: () => this.deps.getRemoteVaultKey(),
        contentRuntime: this.runtime.content,
      });
    });
  }

  async refreshSyncProgress(): Promise<void> {
    await this.runtime.activity.refreshBaseline();
  }

  async hasPendingMutations(): Promise<boolean> {
    const pending = await this.syncStore?.listDirtyEntries(1);
    return (pending?.length ?? 0) > 0;
  }

  async listBlockedSyncFiles(): Promise<SyncBlockedSyncFile[]> {
    const store = this.syncStore;
    if (!store) {
      return [];
    }

    return await listBlockedSyncFiles(store, this.deps.getRemoteVaultKey());
  }

  async listEntryVersionsForPath(
    path: string,
    before: EntryVersionPageCursor | null,
    limit: number,
  ): Promise<SyncEngineEntryVersionsPage | null> {
    return await this.runtime.history.listEntryVersionsForPath(path, before, limit);
  }

  async previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    return await this.runtime.history.previewEntryVersionForPath(path, version);
  }

  async restoreEntryVersionForPath(path: string, version: EntryVersion): Promise<void> {
    await this.runtime.history.restoreEntryVersionForPath(path, version);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return await this.runtime.history.listDeletedEntries(before, limit);
  }

  async restoreDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return await this.runtime.history.restoreDeletedEntries(entries);
  }

  async purgeDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return await this.runtime.history.purgeDeletedEntries(entries);
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    return await this.runtime.history.previewDeletedEntry(entryId, fallbackPath);
  }

  async waitForLocalMutationWork(): Promise<void> {
    await this.runtime.local.wait();
  }

  private requireStore(): SyncStore {
    if (!this.syncStore) {
      throw new Error("Local sync store is not initialized.");
    }

    return this.syncStore;
  }
}

export type { SyncBlockedSyncFile } from "../push/selection/file-size-blocked";
export type SyncEngineEntryVersionsPage = SyncEntryVersionsPage;
