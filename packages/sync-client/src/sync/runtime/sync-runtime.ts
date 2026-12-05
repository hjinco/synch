import type {
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntriesRestoreResult,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
} from "../history/contracts";
import type { ReconcileOnceResult } from "../local/reconcile/reconcile";
import { listBlockedSyncFiles, type SyncBlockedSyncFile } from "../push/selection/file-size-blocked";
import type { PresenceSelection } from "../remote/presence";
import type { DeletedEntryPageCursor, EntryVersion, EntryVersionPageCursor } from "../remote/realtime/protocol";
import type { SyncStopScope } from "../scheduler/contracts";
import { getOrCreateStoredLocalVaultId } from "../store/connection";
import type { SyncStore } from "../store/ports";
import { createSyncServices } from "./composition";
import type { SyncRuntimeDeps } from "./contracts";
export type { SyncRuntimeDeps } from "./contracts";

export class SyncRuntime {
  private syncStore: SyncStore | null = null;
  private readonly services: ReturnType<typeof createSyncServices>;
  private disposal?: Promise<void>;

  constructor(private readonly deps: SyncRuntimeDeps) {
    this.services = createSyncServices(deps, {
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

  dispose(): Promise<void> {
    return this.disposal ??= this.services.dispose();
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
    return this.services.selection.includes(path);
  }

  async getOrCreateLocalVaultId(remoteVaultId: string): Promise<string> {
    return await getOrCreateStoredLocalVaultId(this.requireStore(), remoteVaultId);
  }

  async detachLocalVaultFromServer(): Promise<void> {
    this.services.loop.cancelIsolatedHistory();
    await this.services.loop.withRealtimeSession(async (session) => {
      await session.detachLocalVault();
    });
  }

  async startAutoSync(): Promise<boolean> {
    const started = await this.services.loop.start();
    if (!this.disposal) this.services.polling.start();
    return started;
  }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.services.polling.stop();
    this.services.loop.stop(scope);
  }

  reconnectAutoSync(): void {
    this.services.loop.reconnectNow();
  }

  async resumeAutoSyncConnection(): Promise<void> {
    await this.services.loop.resumeConnection();
    if (!this.disposal) this.services.polling.start();
  }

  hasPolledReconcileSources(): boolean {
    return (
      this.deps.getSyncFileRules().includedHiddenFolders.length > 0 ||
      this.deps.getVaultConfigSyncRules().enabled
    );
  }

  refreshHiddenFolderReconcileTimer(): void {
    if (this.hasPolledReconcileSources()) this.services.polling.start();
    else this.services.polling.stop();
  }

  registerVaultEvents(): void {
    this.deps.changeSource.start({
      eventRecorder: this.services.recorder,
      notifyLocalChange: () => this.notifyLocalChange(),
      // Record the destination while the old path still identifies the entry.
      // Recovery can then rebase the rename onto the installed remote revision.
      runLocalMutationWork: (work, operation) => {
        if (this.disposal) return Promise.reject(new Error("Sync runtime is disposed."));
        return this.services.local.run(work, operation === "rename" ? "after" : "before");
      },
      hasActiveRemoteVaultSession: () => !this.disposal && this.deps.hasActiveRemoteVaultSession(),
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
    if (this.disposal) return;
    this.deps.onLocalChangeQueued?.();
    this.services.loop.notifyLocalChange();
  }

  async syncNow(): Promise<boolean> {
    return await this.services.loop.syncNow();
  }

  async pullOnlyOnce(): Promise<void> {
    await this.services.loop.pullOnlyOnce();
  }

  async flushDebouncedPushAndWaitForInFlight(): Promise<void> {
    await this.waitForLocalMutationWork();
    this.services.loop.flushDebouncedPush();
    await this.services.loop.waitForInFlightDrain();
  }

  hasInFlightSyncWork(): boolean {
    return this.services.local.busy || this.services.loop.hasInFlightWork();
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.services.loop.subscriptions.setStorageStatusWatching(enabled);
  }

  setPresenceWatching(enabled: boolean): void {
    this.services.loop.subscriptions.setPresenceWatching(enabled);
  }

  setPresenceWatchEntryIds(entryIds: string[]): void {
    this.services.loop.subscriptions.setPresenceWatchEntryIds(entryIds);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.services.loop.subscriptions.updatePresence(entryId, selection);
  }

  clearPresence(): void {
    this.services.loop.subscriptions.clearPresence();
  }

  async reconcileOnce(): Promise<ReconcileOnceResult> {
    this.deps.onReconcileStatusChange?.(true);
    try {
      return await this.services.local.run(() =>
        this.services.selection.scan((assertCurrent) => this.services.reconcile.reconcileOnce(assertCurrent)));
    } finally {
      this.deps.onReconcileStatusChange?.(false);
    }
  }

  invalidateDeviceFileRules(): void {
    this.services.selection.invalidate();
  }

  async reapplyAllowedRemoteVaultConfig(): Promise<number> {
    return await this.services.reapplyConfig();
  }

  async refreshSyncProgress(): Promise<void> {
    await this.services.activity.refreshBaseline();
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
  ): Promise<SyncEntryVersionsPage | null> {
    return await this.services.history.listEntryVersionsForPath(path, before, limit);
  }

  async previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    return await this.services.history.previewEntryVersionForPath(path, version);
  }

  async restoreEntryVersionForPath(path: string, version: EntryVersion): Promise<void> {
    await this.services.history.restoreEntryVersionForPath(path, version);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return await this.services.history.listDeletedEntries(before, limit);
  }

  async restoreDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return await this.services.history.restoreDeletedEntries(entries);
  }

  async purgeDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return await this.services.history.purgeDeletedEntries(entries);
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    return await this.services.history.previewDeletedEntry(entryId, fallbackPath);
  }

  async waitForLocalMutationWork(): Promise<void> {
    await this.services.local.wait();
  }

  private requireStore(): SyncStore {
    if (!this.syncStore) {
      throw new Error("Local sync store is not initialized.");
    }

    return this.syncStore;
  }
}

export type { SyncBlockedSyncFile } from "../push/selection/file-size-blocked";
