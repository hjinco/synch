import { wasmRuntime } from "../../wasm";
import type { SyncRuntime } from "../../bindings.js";
import type { PresenceSelection } from "../../realtime-contracts";
import { schedulerConnection } from "../connection";
import type { SyncAutoLoopDeps, SyncStopScope } from "../contracts";

export class SyncAutoLoop {
  readonly schedule: SyncRuntime;

  constructor(deps: SyncAutoLoopDeps) {
    const host = schedulerConnection(deps, () => this.schedule, () => { throw new Error("Unexpected history access"); });
    this.schedule = new (wasmRuntime().SyncRuntime)(host);
  }

  start() { return this.schedule.start(); }
  refreshPolling() { this.schedule.refreshPolling(); }
  stop(scope: SyncStopScope = "all-sessions") { this.schedule.stop(scope === "all-sessions"); }
  shutdown(release: () => Promise<void>) { return this.schedule.shutdown(release); }
  isActive() { return this.schedule.active(); }
  hasInFlightWork() { return this.schedule.syncBusy(); }
  flushDebouncedPush() { this.schedule.flushPush(); }
  waitForInFlightDrain() { return this.schedule.waitSync(); }
  notifyLocalChange() { this.schedule.notifyLocal(); }
  syncNow() { return this.schedule.syncNow(); }
  requestPull() { void this.schedule.requestPull(); }
  async pullOnlyOnce() { await this.schedule.readOnly(); }
  ensureRealtimeSession() { return this.schedule.connect(); }
  detachLocalVault() {
    return this.schedule.detachLocalVault();
  }
  setStorageStatusWatching(enabled: boolean) { this.schedule.watchStorage(enabled); }
  setPresenceWatching(enabled: boolean) { this.schedule.watchPresence(enabled); }
  setPresenceWatchEntryIds(ids: string[]) { this.schedule.presenceEntries(ids); }
  updatePresence(id: string, selection: PresenceSelection) { this.schedule.publishPresence(id, selection); }
  clearPresence() { this.schedule.clearPresence(); }
  reconnectNow() { void this.schedule.resumeConnection(true); }
  resumeConnection() { return this.schedule.resumeConnection(false); }
}
