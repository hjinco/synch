import type { ConnectionIO } from "../../wasm/scheduler-ports";
import { lazyOperations } from "../../wasm/runtime";
import type { PresenceSelection } from "../../realtime-contracts";
import { schedulerConnection, type SchedulerConnection } from "../connection";
import type { SyncAutoLoopDeps, SyncStopScope } from "../contracts";

// Name the Rust scheduler's operations for tests that drive it without a SyncRuntime.
export class SyncAutoLoop {
  readonly connection: ConnectionIO;
  private readonly scheduler: SchedulerConnection;

  constructor(deps: SyncAutoLoopDeps, private readonly schedule = lazyOperations()) {
    this.scheduler = schedulerConnection(deps, schedule);
    this.connection = this.scheduler.connection;
  }

  start() { return this.schedule().start(this.connection); }
  refreshPolling() { this.schedule().refreshPolling(this.connection); }
  stop(scope: SyncStopScope = "all-sessions") { this.schedule().stop(this.connection, scope === "all-sessions"); }
  shutdown(release: () => Promise<void>) { return this.schedule().shutdown(this.connection, release); }
  isActive() { return this.schedule().active(); }
  hasInFlightWork() { return this.schedule().syncBusy(this.connection); }
  flushDebouncedPush() { this.schedule().flushPush(this.connection); }
  waitForInFlightDrain() { return this.schedule().waitSync(this.connection); }
  notifyLocalChange() { this.schedule().notifyLocal(this.connection); }
  syncNow() { return this.schedule().syncNow(this.connection); }
  requestPull() { void this.schedule().requestPull(this.connection); }
  async pullOnlyOnce() { await this.schedule().readOnly(this.connection, this.scheduler.replica()); }
  ensureRealtimeSession() { return this.schedule().connect(this.connection); }
  detachLocalVault() {
    this.scheduler.cancelHistory();
    return this.schedule().detachLocalVault(this.connection);
  }
  setStorageStatusWatching(enabled: boolean) { this.schedule().watchStorage(this.connection, enabled); }
  setPresenceWatching(enabled: boolean) { this.schedule().watchPresence(this.connection, enabled); }
  setPresenceWatchEntryIds(ids: string[]) { this.schedule().presenceEntries(this.connection, ids); }
  updatePresence(id: string, selection: PresenceSelection) { this.schedule().publishPresence(this.connection, id, selection); }
  clearPresence() { this.schedule().clearPresence(this.connection); }
  reconnectNow() { void this.schedule().resumeConnection(this.connection, true); }
  resumeConnection() { return this.schedule().resumeConnection(this.connection, false); }
}
