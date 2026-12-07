import type { ConnectionIO } from "../wasm/scheduler-ports";
import { lazyOperations, wasmRuntime } from "../wasm/runtime";
import type { PresenceSelection, SyncRealtimeSession } from "../realtime-contracts";
import { connectionIO, replicaIO, isolatedIO } from "./session-io";
import type { SyncAutoLoopDeps, SyncStopScope } from "./contracts";

export class SyncAutoLoop {
  private readonly connection: ConnectionIO;
  private readonly lifetime = new AbortController();
  private historyLifetime = new AbortController();

  constructor(private readonly deps: SyncAutoLoopDeps, private readonly schedule = lazyOperations()) {
    this.connection = connectionIO(deps, schedule, {
      cancelHistory: () => this.cancelIsolatedHistory(),
      cancelReplica: () => this.lifetime.abort(),
    });
  }

  start() { return this.schedule().start(this.connection); }
  refreshPolling() { this.schedule().refreshPolling(this.connection); }
  stop(scope: SyncStopScope = "all-sessions") {
    this.schedule().stop(this.connection, scope === "all-sessions");
  }

  shutdown(release: () => Promise<void>): Promise<void> {
    return this.schedule().shutdown(this.connection, release);
  }

  isActive() { return this.schedule().active(); }
  hasInFlightWork() { return this.schedule().syncBusy(this.connection); }
  flushDebouncedPush() { this.schedule().flushPush(this.connection); }
  waitForInFlightDrain() { return this.schedule().waitSync(this.connection); }
  notifyLocalChange() { this.schedule().notifyLocal(this.connection); }
  syncNow() { return this.schedule().syncNow(this.connection); }
  requestPull() { void this.schedule().requestPull(this.connection); }

  async pullOnlyOnce(): Promise<void> {
    await this.schedule().readOnly(this.connection, replicaIO(this.deps, this.lifetime.signal));
  }

  ensureRealtimeSession(): Promise<void> {
    return this.schedule().connect(this.connection);
  }

  cancelIsolatedHistory(): void {
    this.historyLifetime.abort();
    this.historyLifetime = new AbortController();
  }

  pullHistory(session: SyncRealtimeSession): Promise<void> {
    return this.schedule().pullHistory(this.connection, session);
  }

  withHistorySession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    return wasmRuntime().withSession(
      this.schedule(), this.connection, work, () => isolatedIO(this.deps, this.historyLifetime.signal),
    );
  }

  withRealtimeSession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    return wasmRuntime().withSession(this.schedule(), this.connection, work);
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.schedule().watchStorage(this.connection, enabled);
  }

  setPresenceWatching(enabled: boolean): void {
    this.schedule().watchPresence(this.connection, enabled);
  }

  setPresenceWatchEntryIds(ids: string[]): void {
    this.schedule().presenceEntries(this.connection, ids);
  }

  updatePresence(id: string, selection: PresenceSelection): void {
    this.schedule().publishPresence(this.connection, id, selection);
  }

  clearPresence(): void {
    this.schedule().clearPresence(this.connection);
  }

  reconnectNow(): void {
    void this.schedule().resumeConnection(this.connection, true);
  }

  resumeConnection(): Promise<void> {
    return this.schedule().resumeConnection(this.connection, false);
  }
}
