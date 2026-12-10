import { createSyncEngine, type SyncEngine } from "./engine";
import type { SyncEngineDeps } from "./host/platform";
import type { ReconcileOnceResult } from "./host/local";
import type { SyncStopScope } from "./types";
import type { SyncStore } from "./store";

export type SyncRuntimeDeps = Omit<SyncEngineDeps, "shouldDeferSyncWork" | "onLocalChangeQueued"> & {
  getSyncIntervalMs?: () => number;
  canSync?: () => boolean;
  onPendingChange?: () => void;
};

export type SyncPresence = Pick<SyncEngine,
  "setPresenceWatchEntryIds" | "setPresenceWatching" | "updatePresence" | "clearPresence"
>;
export type SyncHistory = Pick<SyncEngine,
  "listEntryVersionsForPath" | "previewEntryVersionForPath" | "restoreEntryVersionForPath" |
  "listDeletedEntries" | "restoreDeletedEntries" | "purgeDeletedEntries" | "previewDeletedEntry"
>;

export interface SyncResult {
  scan: ReconcileOnceResult;
  complete: boolean;
}

export class SyncRuntime {
  private readonly engine: SyncEngine;
  constructor(private readonly deps: SyncRuntimeDeps) {
    this.engine = createSyncEngine({
      ...deps,
      shouldDeferSyncWork: () => false,
      onLocalChangeQueued: () => {
        if (this.intervalMs > 0 && !this.engine.periodicBusy()) deps.onPendingChange?.();
      },
    });
  }

  private get intervalMs(): number {
    return this.deps.getSyncIntervalMs?.() ?? 0;
  }

  get presence(): SyncPresence { return this.engine; }
  get history(): SyncHistory { return this.engine; }

  hasStore() { return this.engine.hasStore(); }
  setStore(store: SyncStore) {
    this.engine.setStore(store);
  }

  detachStore() {
    return this.engine.detachStore();
  }

  closeStore() {
    return this.engine.closeStore();
  }

  async refreshDeviceState() {
    this.engine.invalidateDeviceFileRules();
    await this.engine.refreshSyncProgress();
  }

  readLocalVaultId() { return this.engine.readLocalVaultId(); }
  detachLocalVaultFromServer() { return this.engine.detachLocalVaultFromServer(); }
  registerVaultEvents() { this.engine.registerVaultEvents(); }
  setStorageStatusWatching(enabled: boolean) { this.engine.setStorageStatusWatching(enabled); }
  getEntryIdForPath(path: string) { return this.engine.getEntryIdForPath(path); }
  getPathForEntryId(id: string) { return this.engine.getPathForEntryId(id); }
  shouldSyncPath(path: string) { return this.engine.shouldSyncPath(path); }
  listBlockedSyncFiles() { return this.engine.listBlockedSyncFiles(); }

  async dispose({ drain = false } = {}): Promise<void> {
    this.stopAutoSync();
    try {
      if (drain) await this.drain();
      else await Promise.allSettled([this.engine.waitPeriodic(), this.engine.waitRescans()]);
    } finally {
      try {
        await this.closeStore();
      } finally {
        await this.engine.dispose();
      }
    }
  }

  hasInFlightSync(): boolean {
    return this.engine.periodicBusy() || this.engine.hasInFlightSyncWork();
  }

  async drain(): Promise<void> {
    await Promise.all([this.engine.flushDebouncedPushAndWaitForInFlight(), this.engine.waitPeriodic(), this.engine.waitRescans()]);
  }

  /** Run a complete cycle and release its connection before returning to a one-shot caller. */
  syncOnce(onScan?: (scan: ReconcileOnceResult) => void): Promise<SyncResult> {
    return this.engine.syncOnce(onScan);
  }

  pullOnce(): Promise<void> {
    return this.engine.pullOnlyOnce();
  }

  startWatching() { return this.engine.startWatching(); }

  async stopWatching(): Promise<void> {
    this.stopAutoSync();
    await this.engine.waitRescans();
  }

  requestReconcile() { return this.engine.requestReconcile(); }

  startAutoSync() { return this.engine.activate(false); }
  resumeAutoSync() { return this.engine.activate(true); }

  syncNow() { return this.engine.syncFiles(); }

  updateDeviceFileRules(save: (changed: () => void) => Promise<boolean>) {
    return this.engine.updateDeviceFileRules(save);
  }

  reconcileAfterFileRuleChange() { return this.engine.reconcileAfterFileRuleChange(); }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.engine.setStorageStatusWatching(false);
    this.engine.setPresenceWatching(false);
    this.engine.stopAutoSync(scope);
    this.deps.setStorageStatus(null);
  }

}
