import { createSyncEngine, type SyncEngine } from "./engine";
import type { SyncEngineDeps } from "./host/platform";
import type { ReconcileOnceResult, SyncResult } from "./host/local";
import type { SyncStopScope } from "./types";
import type { SyncStore } from "./store";

export type SyncRuntimeDeps = Omit<SyncEngineDeps, "shouldDeferSyncWork" | "onLocalChangeQueued">;

export type SyncPresence = Pick<SyncEngine,
  "getPresenceEntryIds" | "getPresencePath" | "setPresenceWatch" | "updatePresence" | "clearPresence"
>;
export type SyncHistory = Pick<SyncEngine,
  "listEntryVersionsForPath" | "previewEntryVersionForPath" | "restoreEntryVersionForPath" |
  "listDeletedEntries" | "restoreDeletedEntries" | "purgeDeletedEntries" | "previewDeletedEntry"
>;

export class SyncRuntime {
  private readonly engine: SyncEngine;

  constructor(deps: SyncRuntimeDeps) {
    this.engine = createSyncEngine(deps);
  }

  get presence(): SyncPresence { return this.engine; }
  get history(): SyncHistory { return this.engine; }

  hasStore() { return this.engine.hasStore(); }
  /** Takes ownership of the store, closing a new handle if initialization fails. */
  attachVault(store: SyncStore, remoteVaultId: string, signal?: AbortSignal): Promise<string> {
    return this.engine.attachVault(store, remoteVaultId, signal ? { signal } : undefined);
  }
  closeStore() { return this.engine.closeStore(); }
  readLocalVaultId() { return this.engine.readLocalVaultId(); }
  detachLocalVaultFromServer() { return this.engine.detachLocalVaultFromServer(); }
  registerVaultEvents() { this.engine.registerVaultEvents(); }
  setStorageStatusWatching(enabled: boolean) { this.engine.setStorageStatusWatching(enabled); }
  getEntryIdForPath(path: string) { return this.engine.getEntryIdForPath(path); }
  getPathForEntryId(id: string) { return this.engine.getPathForEntryId(id); }
  shouldSyncPath(path: string) { return this.engine.shouldSyncPath(path); }
  listBlockedSyncFiles() { return this.engine.listBlockedSyncFiles(); }

  dispose({ drain = false } = {}) { return this.engine.disposeSession(drain); }
  hasInFlightSync() { return this.engine.hasInFlightSyncWork(); }
  drain() { return this.engine.drain(); }

  /** Run a complete cycle and release its connection before returning to a one-shot caller. */
  syncOnce(onScan?: (scan: ReconcileOnceResult) => void): Promise<SyncResult> {
    return this.engine.syncOnce(onScan);
  }

  pullOnce(): Promise<void> {
    return this.engine.pullOnlyOnce();
  }

  startWatching() { return this.engine.startWatching(); }
  stopWatching() { return this.engine.stopWatching(); }
  requestReconcile() { return this.engine.requestReconcile(); }

  startAutoSync() { return this.engine.startScheduledSync(); }
  resumeAutoSync() { return this.engine.resumeScheduledSync(); }
  syncNow() { return this.engine.syncFiles(); }

  updateDeviceFileRules(save: (changed: () => void) => Promise<boolean>) {
    return this.engine.updateDeviceFileRules(save);
  }

  reconcileAfterFileRuleChange() { return this.engine.reconcileAfterFileRuleChange(); }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.engine.stopSession(scope);
  }
}
