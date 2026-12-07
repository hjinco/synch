import { wasmPath } from "../rules/wasm-path";
import { syncStateCoordinator } from "../state/coordination";
import { recordChange } from "./local-events";
import type {
  DeletedEntryPageCursor, EntryVersion, EntryVersionPageCursor,
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntriesRestoreResult,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
} from "../history-contracts";
import type { ReconcileOnceResult } from "./scan-io";
import type { PresenceSelection } from "../realtime-contracts";
import type { SyncStopScope } from "../scheduler/contracts";
import { getOrCreateStoredLocalVaultId } from "../store/connection";
import type { SyncStore } from "../store/ports";
import type { SyncBlockedSyncFile } from "../store/records";
import { createSyncServices } from "./composition";
import type { SyncRuntimeDeps } from "./contracts";
export type { SyncBlockedSyncFile } from "../store/records";
export type { SyncRuntimeDeps } from "./contracts";

export class SyncRuntime {
  private syncStore: SyncStore | null = null;
  private readonly services: ReturnType<typeof createSyncServices>;

  constructor(private readonly deps: SyncRuntimeDeps) {
    this.services = createSyncServices(deps, {
      getStore: () => this.syncStore,
      requireStore: () => this.requireStore(),
      notifyLocalChange: () => this.notifyLocalChange(),
      hasPolledSources: () => this.hasPolledReconcileSources(),
    });
  }

  setStore(store: SyncStore): void {
    this.services.ops().attachState(syncStateCoordinator(store));
    this.syncStore = store;
  }

  hasStore(): boolean {
    return this.syncStore !== null;
  }

  detachStore(): SyncStore | null {
    const store = this.syncStore;
    if (store) this.services.ops().detachState();
    this.syncStore = null;
    return store;
  }

  async closeStore(): Promise<void> {
    const store = this.detachStore();
    await store?.close();
  }

  dispose(): Promise<void> {
    return this.services.dispose();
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
    return this.services.includes(path);
  }

  async getOrCreateLocalVaultId(remoteVaultId: string): Promise<string> {
    return await getOrCreateStoredLocalVaultId(this.requireStore(), remoteVaultId);
  }

  async detachLocalVaultFromServer(): Promise<void> {
    await this.services.loop.detachLocalVault();
  }

  startAutoSync(): Promise<boolean> {
    return this.services.loop.start();
  }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.services.loop.stop(scope);
  }

  reconnectAutoSync(): void {
    this.services.loop.reconnectNow();
  }

  resumeAutoSyncConnection(): Promise<void> {
    return this.services.loop.resumeConnection();
  }

  hasPolledReconcileSources(): boolean {
    return (
      this.deps.getSyncFileRules().includedHiddenFolders.length > 0 ||
      this.deps.getVaultConfigSyncRules().enabled
    );
  }

  refreshHiddenFolderReconcileTimer(): void {
    this.services.loop.refreshPolling();
  }

  registerVaultEvents(): void {
    this.deps.changeSource.start({
      handleLocalChange: async (event, isCurrent) => {
        this.services.ops().assertOpen();
        // A rename must claim the original entry before recovery rebases its revision.
        return this.services.local(async () => {
          if (isCurrent && !isCurrent()) return "ignored";
          const change = await recordChange(this.services.events, event);
          if (typeof change === "string") return change;
          this.deps.diagnostics.record({ type: "local_file_queued", source: "event", ...change });
          this.notifyLocalChange();
          return "queued";
        }, event.operation === "rename");
      },
      hasActiveRemoteVaultSession: () => !this.services.ops().disposed && this.deps.hasActiveRemoteVaultSession(),
      onError: (error, event) => {
        if (event) this.deps.diagnostics.record({
          type: "file_sync_failed", direction: "local", ...event, reason: "queue_failed",
        });
        void this.deps.onSyncError(error, "sync_event_handling");
      },
    });
  }

  notifyLocalChange(): void {
    if (this.services.ops().disposed) return;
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
    return this.services.ops().busy || this.services.loop.hasInFlightWork();
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.services.loop.setStorageStatusWatching(enabled);
  }

  setPresenceWatching(enabled: boolean): void {
    this.services.loop.setPresenceWatching(enabled);
  }

  setPresenceWatchEntryIds(entryIds: string[]): void {
    this.services.loop.setPresenceWatchEntryIds(entryIds);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.services.loop.updatePresence(entryId, selection);
  }

  clearPresence(): void {
    this.services.loop.clearPresence();
  }

  async reconcileOnce(): Promise<ReconcileOnceResult> {
    this.services.ops().assertOpen();
    return this.services.reconcile();
  }

  invalidateDeviceFileRules(): void {
    this.services.ops().invalidate();
  }

  async reapplyAllowedRemoteVaultConfig(): Promise<number> {
    this.services.ops().assertOpen();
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
    return this.services.listBlocked();
  }

  async listEntryVersionsForPath(
    path: string,
    before: EntryVersionPageCursor | null,
    limit: number,
  ): Promise<SyncEntryVersionsPage | null> {
    return await this.services.ops().listEntryVersionsForPath(this.services.history, wasmPath(path), before, limit);
  }

  async previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    return await this.services.ops().previewEntryVersionForPath(this.services.history, wasmPath(path), version);
  }

  async restoreEntryVersionForPath(path: string, version: EntryVersion): Promise<void> {
    await this.services.ops().restoreEntryVersionForPath(this.services.history, wasmPath(path), version);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return await this.services.ops().listDeletedEntries(this.services.history, before, limit);
  }

  async restoreDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return await this.services.ops().restoreDeletedEntries(this.services.history, entries);
  }

  async purgeDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return await this.services.ops().purgeDeletedEntries(this.services.history, entries);
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    return await this.services.ops().previewDeletedEntry(this.services.history, entryId, wasmPath(fallbackPath));
  }

  async waitForLocalMutationWork(): Promise<void> {
    await this.services.ops().wait();
  }

  private requireStore(): SyncStore {
    if (!this.syncStore) {
      throw new Error("Local sync store is not initialized.");
    }

    return this.syncStore;
  }
}
