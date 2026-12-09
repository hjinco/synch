import { syncStateCoordinator } from "../state/coordination";
import type {
  DeletedEntryPageCursor, EntryVersion, EntryVersionPageCursor,
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntriesRestoreResult,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
} from "../history-contracts";
import type { ReconcileOnceResult } from "../host/local";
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
  private readonly services: ReturnType<typeof createSyncServices>;

  constructor(private readonly deps: SyncRuntimeDeps) {
    this.services = createSyncServices(deps);
  }

  setStore(store: SyncStore): void {
    this.services.runtime.setStore(store, syncStateCoordinator(store));
  }

  hasStore(): boolean {
    return this.services.getStore() !== null;
  }

  detachStore(): SyncStore | null {
    return this.services.runtime.detachStore() ?? null;
  }

  async closeStore(): Promise<void> {
    await this.services.runtime.closeStore();
  }

  dispose(): Promise<void> {
    return this.services.dispose();
  }

  async readLocalVaultId(): Promise<string> {
    return (await this.services.requireStore().readSyncConnection())?.localVaultId ?? "";
  }

  async getEntryIdForPath(path: string): Promise<string | null> {
    return (await this.services.getStore()?.getEntryByPath(path))?.entryId ?? null;
  }

  async getPathForEntryId(entryId: string): Promise<string | null> {
    return (await this.services.getStore()?.getEntryById(entryId))?.path ?? null;
  }

  shouldSyncPath(path: string): boolean {
    return this.services.includes(path);
  }

  async getOrCreateLocalVaultId(remoteVaultId: string): Promise<string> {
    return await getOrCreateStoredLocalVaultId(this.services.requireStore(), remoteVaultId);
  }

  async detachLocalVaultFromServer(): Promise<void> {
    await this.services.runtime.detachLocalVault();
  }

  async startAutoSync(): Promise<boolean> {
    return this.services.runtime.start();
  }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.services.runtime.stop(scope === "all-sessions");
  }

  reconnectAutoSync(): void {
    void this.services.runtime.resumeConnection(true);
  }

  async resumeAutoSyncConnection(): Promise<void> {
    return this.services.runtime.resumeConnection(false);
  }

  hasPolledReconcileSources(): boolean {
    return this.services.hasPolledSources();
  }

  refreshHiddenFolderReconcileTimer(): void {
    this.services.runtime.refreshPolling();
  }

  registerVaultEvents(): void {
    this.deps.changeSource.start({
      handleLocalChange: async (event, isCurrent) =>
        this.services.runtime.handleLocalChange(this.services.events, event, isCurrent),
      hasActiveRemoteVaultSession: () => !this.services.runtime.disposed && this.deps.hasActiveRemoteVaultSession(),
      onError: (error, event) => {
        if (event) this.deps.diagnostics.record({
          type: "file_sync_failed", direction: "local", ...event, reason: "queue_failed",
        });
        void this.deps.onSyncError(error, "sync_event_handling");
      },
    });
  }

  notifyLocalChange(): void {
    this.services.notifyLocalChange();
  }

  async syncNow(): Promise<boolean> {
    return await this.services.runtime.syncNow();
  }

  async pullOnlyOnce(): Promise<void> {
    await this.services.runtime.readOnly();
  }

  async flushDebouncedPushAndWaitForInFlight(): Promise<void> {
    await this.waitForLocalMutationWork();
    this.services.runtime.flushPush();
    await this.services.runtime.waitSync();
  }

  hasInFlightSyncWork(): boolean {
    return this.services.runtime.busy || this.services.runtime.syncBusy();
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.services.runtime.watchStorage(enabled);
  }

  setPresenceWatching(enabled: boolean): void {
    this.services.runtime.watchPresence(enabled);
  }

  setPresenceWatchEntryIds(entryIds: string[]): void {
    this.services.runtime.presenceEntries(entryIds);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.services.runtime.publishPresence(entryId, selection);
  }

  clearPresence(): void {
    this.services.runtime.clearPresence();
  }

  async reconcileOnce(): Promise<ReconcileOnceResult> {
    return this.services.runtime.reconcile();
  }

  invalidateDeviceFileRules(): void {
    this.services.runtime.invalidate();
  }

  async reapplyAllowedRemoteVaultConfig(): Promise<number> {
    return await this.services.runtime.reapply();
  }

  async refreshSyncProgress(): Promise<void> {
    await this.services.activity.refreshBaseline();
  }

  async hasPendingMutations(): Promise<boolean> {
    const pending = await this.services.getStore()?.listDirtyEntries(1);
    return (pending?.length ?? 0) > 0;
  }

  async listBlockedSyncFiles(): Promise<SyncBlockedSyncFile[]> {
    return this.services.listBlockedSyncFiles();
  }

  async listEntryVersionsForPath(
    path: string,
    before: EntryVersionPageCursor | null,
    limit: number,
  ): Promise<SyncEntryVersionsPage | null> {
    return await this.services.runtime.listEntryVersionsForPath(path, before, limit);
  }

  async previewEntryVersionForPath(
    path: string,
    version: EntryVersion,
  ): Promise<SyncEntryVersionPreview> {
    return await this.services.runtime.previewEntryVersionForPath(path, version);
  }

  async restoreEntryVersionForPath(path: string, version: EntryVersion): Promise<void> {
    await this.services.runtime.restoreEntryVersionForPath(path, version);
  }

  async listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    limit: number,
  ): Promise<SyncDeletedEntriesPage> {
    return await this.services.runtime.listDeletedEntries(before, limit);
  }

  async restoreDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesRestoreResult> {
    return await this.services.runtime.restoreDeletedEntries(entries);
  }

  async purgeDeletedEntries(
    entries: Array<{ entryId: string; revision: number }>,
  ): Promise<SyncDeletedEntriesPurgeResult> {
    return await this.services.runtime.purgeDeletedEntries(entries);
  }

  async previewDeletedEntry(
    entryId: string,
    fallbackPath: string,
  ): Promise<SyncEntryVersionPreview> {
    return await this.services.runtime.previewDeletedEntry(entryId, fallbackPath);
  }

  async waitForLocalMutationWork(): Promise<void> {
    await this.services.runtime.wait();
  }
}
