import { wasmRuntime } from "../../wasm";
import type { SyncRuntime } from "../../bindings.js";
import type { PresenceSelection } from "../../realtime-contracts";
import { schedulerConnection } from "../connection";
import type { SyncAutoLoopDeps, SyncStopScope } from "../contracts";

export class SyncAutoLoop {
  readonly schedule: SyncRuntime;

  private release: () => Promise<void> = async () => {};

  constructor(deps: SyncAutoLoopDeps) {
    const host = schedulerConnection(deps, () => this.schedule, {
      history: () => { throw new Error("Unexpected history access"); },
      registerVaultEvents() {},
      localQueued() {},
      async refreshSyncProgress() {},
      release: () => this.release(),
    });
    this.schedule = new (wasmRuntime().SyncRuntime)(host);
  }

  start() { return this.schedule.startAutoSync(); }
  refreshPolling() { this.schedule.refreshHiddenFolderReconcileTimer(); }
  stop(scope: SyncStopScope = "all-sessions") { this.schedule.stopAutoSync(scope); }
  shutdown(release: () => Promise<void>) { if (!this.schedule.disposed) this.release = release; return this.schedule.dispose(); }
  isActive() { return this.schedule.active(); }
  hasInFlightWork() { return this.schedule.hasInFlightSyncWork(); }
  flushDebouncedPush() { this.schedule.flushPush(); }
  waitForInFlightDrain() { return this.schedule.waitSync(); }
  notifyLocalChange() { this.schedule.notifyLocalChange(); }
  syncNow() { return this.schedule.syncNow(); }
  requestPull() { void this.schedule.requestPull(); }
  async pullOnlyOnce() { await this.schedule.pullOnlyOnce(); }
  ensureRealtimeSession() { return this.schedule.connect(); }
  detachLocalVault() {
    return this.schedule.detachLocalVaultFromServer();
  }
  setStorageStatusWatching(enabled: boolean) { this.schedule.setStorageStatusWatching(enabled); }
  setPresenceWatching(enabled: boolean) { this.schedule.setPresenceWatching(enabled); }
  setPresenceWatchEntryIds(ids: string[]) { this.schedule.setPresenceWatchEntryIds(ids); }
  updatePresence(id: string, selection: PresenceSelection) { this.schedule.updatePresence(id, selection); }
  clearPresence() { this.schedule.clearPresence(); }
  reconnectNow() { void this.schedule.reconnectAutoSync(); }
  resumeConnection() { return this.schedule.resumeAutoSyncConnection(); }
}
