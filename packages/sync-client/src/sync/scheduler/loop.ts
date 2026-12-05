import type { ScheduleStatus, SyncWork, WorkAction } from "@synch/sync-engine";
import { isRemoteVaultUnavailableError } from "../../remote-vault/unavailable";
import { RecoveryPendingDependenciesError } from "../pull/manifest/recovery";
import type { StalePushMutation } from "../push/types";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { RealtimeConnection } from "./connection";
import { isCurrent, type SyncAutoLoopDeps, type SyncStopScope } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { pullWithReadOnlySession, withIsolatedSession } from "./isolated-session";
import { recoverStaleMutations } from "./stale";
import { SyncSessionSubscriptions } from "./subscriptions";
import { AutoSyncTimers } from "./timers";

const DEFAULT_PUSH_DEBOUNCE_MS = 100;
const DEFAULT_SYNC_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_SYNC_RETRY_MAX_DELAY_MS = 30_000;

export class SyncAutoLoop {
  private readonly connection: RealtimeConnection;
  private readonly sessionTasks = new Set<Promise<unknown>>();
  private readonly lifetime = new AbortController();
  private historyLifetime = new AbortController();
  private historyQueue: Promise<void> | null = null;
  private drainPromise: Promise<void> | null = null;
  private pullOnlyPromise: Promise<void> | null = null;
  private readonly timers = new AutoSyncTimers();
  readonly subscriptions: SyncSessionSubscriptions;

  constructor(private readonly deps: SyncAutoLoopDeps) {
    this.subscriptions = new SyncSessionSubscriptions(
      deps,
      () => this.connection.session,
      error => this.handleError(error),
    );
    this.connection = new RealtimeConnection(deps, this.timers, this.subscriptions, {
      pendingHistory: () => this.historyQueue,
      track: task => this.trackSessionTask(task),
      queue: (work) => this.queue(work),
      onConnected: () => {
        const status = this.deps.engine.status();
        if (!hasPending(status)) this.reportIdle(status);
        else if (!this.shouldDeferSyncWork()) void this.drain();
      },
      requestPull: () => this.requestPull(),
      drainUnlessDeferred: () => {
        if (!this.shouldDeferSyncWork()) void this.drain();
      },
      handleTerminalError: (error) => this.handleTerminalError(error),
      handleError: (error) => this.handleError(error),
    });
  }

  async start(): Promise<boolean> {
    this.assertOpen();
    if (this.isActive()) {
      return false;
    }

    this.assertNoPullOnlySession();
    this.deps.engine.dispatch("start");
    await this.ensureRealtimeSession();
    return true;
  }

  stop(scope: SyncStopScope = "all-sessions"): void {
    this.deps.engine.dispatch("stop");
    if (scope === "all-sessions") this.cancelIsolatedHistory();
    const session = this.connection.detach();
    this.timers.clearAll();
    this.subscriptions.resetPresence();
    session?.close();
  }

  flushDebouncedPush(): void {
    if (!this.isActive() || !this.timers.has("push")) {
      return;
    }

    this.timers.clear("push");
    this.deps.engine.dispatch({ kind: "queue", work: "push" });
    this.deps.onSyncScheduled?.();
  }

  async waitForInFlightDrain(): Promise<void> {
    await this.pullOnlyPromise;
    await this.drain();
    while (this.drainPromise) {
      await this.drainPromise;
    }
  }

  assertOpen(): void {
    if (this.lifetime.signal.aborted) throw new Error("Sync runtime is disposed.");
  }

  async shutdown(): Promise<void> {
    this.lifetime.abort();
    this.stop();
    await Promise.allSettled([
      this.pullOnlyPromise, this.drainPromise, this.historyQueue, this.connection.connecting, ...this.sessionTasks,
    ]);
  }

  private async trackSessionTask<T>(task: Promise<T>): Promise<T> {
    this.sessionTasks.add(task);
    try {
      return await task;
    } finally {
      this.sessionTasks.delete(task);
    }
  }

  hasInFlightWork(): boolean {
    return this.pullOnlyPromise !== null || this.drainPromise !== null || this.timers.has("push");
  }

  notifyLocalChange(): void {
    const active = this.isActive();
    const action = this.deps.engine.localChange(active && this.shouldDeferSyncWork());
    if (action === "ignore") return;
    if (action === "queue") {
      this.deps.onSyncDeferred?.();
      return;
    }

    this.deps.onSyncScheduled?.();
    this.timers.set("push", () => {
      this.deps.engine.dispatch({ kind: "queue", work: "push" });
      void this.drain();
    }, this.deps.pushDebounceMs ?? DEFAULT_PUSH_DEBOUNCE_MS);
  }

  async syncNow(): Promise<boolean> {
    const { active, generation } = this.deps.engine.status();
    if (!active) return false;
    this.timers.clear("push");
    this.deps.onSyncScheduled?.();
    this.deps.engine.dispatch({ kind: "queue", work: "both" });
    await this.drain(true);
    const status = this.deps.engine.status();
    return (
      status.active && status.generation === generation && !hasPending(status) &&
      !this.timers.has("syncRetry") &&
      !this.timers.has("reconnect")
    );
  }

  /**
   * Pull remote changes once without reconciling or uploading local changes.
   *
   * This deliberately uses a short-lived realtime session outside the normal
   * auto-sync drain loop, so pending local mutations are never scheduled for
   * push. It is intended for read-only replicas such as backup hosts.
   */
  async pullOnlyOnce(): Promise<void> {
    this.assertOpen();
    this.assertNoPullOnlySession();
    if (this.isActive() || this.connection.connecting || this.drainPromise || this.historyQueue) {
      throw new Error(
        "Pull-only sync requires the auto-sync loop and all in-flight sync work to be stopped.",
      );
    }

    const running = pullWithReadOnlySession(this.deps, this.lifetime.signal);
    this.pullOnlyPromise = running;
    try {
      await running;
    } finally {
      this.pullOnlyPromise = null;
    }
  }

  private assertNoPullOnlySession(): void {
    if (this.pullOnlyPromise) {
      throw new Error("Sync cannot open another session while a pull-only session is running.");
    }
  }

  requestPull(): void {
    if (!this.isActive()) {
      return;
    }

    if (this.queue("pull")) void this.drain();
  }

  ensureRealtimeSession(): Promise<void> {
    return this.connection.ensureRealtimeSession();
  }

  cancelIsolatedHistory(): void {
    if (!this.historyQueue) return;
    this.historyLifetime.abort();
    this.historyLifetime = new AbortController();
  }

  async withHistorySession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    // A history lookup can finish reading the store after shutdown.
    this.assertOpen();
    if (this.isActive()) return this.withRealtimeSession(work);
    this.assertNoPullOnlySession();
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");

    // The server allows one socket per device and vault. Also wait for any
    // handshake that was still in flight when the previous auto loop stopped.
    const previous = this.historyQueue ?? this.connection.connecting;
    const { signal } = this.historyLifetime;
    const open = async () => {
      if (signal.aborted) throw new Error("Sync session was stopped.");
      const cursor = await store.getCursor();
      return withIsolatedSession(this.deps, cursor, work, { signal });
    };
    const request = previous ? previous.then(open, open) : open();
    const done = request.then(() => {}, () => {});
    this.historyQueue = done;
    try {
      return await request;
    } finally {
      if (this.historyQueue === done) this.historyQueue = null;
    }
  }

  withRealtimeSession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    return this.trackSessionTask(this.runWithRealtimeSession(work));
  }

  private async runWithRealtimeSession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    this.assertOpen();
    this.assertNoPullOnlySession();
    if (!this.isActive()) {
      this.deps.engine.dispatch("start");
    }

    const run = this.deps.engine.status().generation;
    await this.ensureRealtimeSession();
    const session = this.connection.session;
    if (!isCurrent(this.deps.engine, run) || !session) {
      throw new Error("Sync realtime session is not connected.");
    }

    return await work(session);
  }

  reconnectNow(): void {
    this.connection.reconnectNow();
  }

  resumeConnection(): Promise<void> {
    return this.connection.resumeConnection();
  }

  private async drain(force = false): Promise<void> {
    const status = this.deps.engine.status();
    const run = status.generation;
    if (
      !status.active ||
      (!force && (this.shouldDeferSyncWork() || this.timers.has("syncRetry")))
    ) {
      return await (this.drainPromise ?? Promise.resolve());
    }
    if (this.drainPromise) {
      await this.drainPromise;
      if (isCurrent(this.deps.engine, run)) await this.drain(force);
      return;
    }
    if (!hasPending(status)) return;

    const running = this.drainUntilIdle(run);
    this.drainPromise = running;
    try {
      await running;
    } finally {
      if (this.drainPromise === running) {
        this.drainPromise = null;
      }
      if (this.shouldContinueDrain()) {
        void this.drain();
      }
    }
  }

  private async drainUntilIdle(run: number): Promise<void> {
    // Work queued as the last batch settles must finish before reporting idle.
    for (;;) {
      await this.runDrainLoop(run);
      const status = this.deps.engine.status();
      if (!status.active || status.generation !== run) return;
      if (!this.shouldContinueDrain(status)) break;
    }
    this.deps.engine.dispatch(this.timers.has("syncRetry") ? "retry" : "idle");
    this.reportIdle();
  }

  private reportIdle(status = this.deps.engine.status()): void {
    if (status.liveAndIdle && !hasPending(status) && !this.timers.has("push")) {
      this.deps.onIdle?.();
    }
  }

  private shouldContinueDrain(status = this.deps.engine.status()): boolean {
    return (
      status.active && hasPending(status) &&
      !this.timers.has("reconnect") &&
      !this.timers.has("syncRetry") &&
      !this.shouldDeferSyncWork()
    );
  }

  private async runDrainLoop(run: number): Promise<void> {
    for (;;) {
      const first = this.deps.engine.beginBatch(run);
      if (!first) return;
      try {
        await this.ensureRealtimeSession();
        if (!isCurrent(this.deps.engine, run)) return;
        const session = this.connection.session;
        if (!session) {
          this.deps.engine.dispatch({ kind: "requeue", priority: null });
          if (!this.timers.has("reconnect")) this.scheduleSyncRetry();
          return;
        }
        await this.runBatch(run, session, first);
        if (!isCurrent(this.deps.engine, run)) return;
        this.resetSyncRetry();
      } catch (error) {
        if (!isCurrent(this.deps.engine, run)) return;
        if (this.handleTerminalError(error)) return;
        this.deps.engine.dispatch({
          kind: "requeue", priority: error instanceof RecoveryPendingDependenciesError ? error.entryIds : null,
        });
        if (!isRealtimeConnectionError(error) && !(error instanceof DeviceFileRulesChangedError)) {
          this.handleError(error);
        }
        this.scheduleSyncRetry();
        return;
      }
    }
  }

  private async runBatch(run: number, session: SyncRealtimeSession, first: WorkAction): Promise<void> {
    const { engine } = this.deps;
    let stale: StalePushMutation[] = [];
    let action: WorkAction | null = first;
    while (action) {
      if (action.kind === "stop") {
        try {
          await this.deps.onStorageQuotaExceeded?.();
        } finally {
          if (isCurrent(engine, run)) {
            this.stop();
            this.deps.onTerminalStop?.({ type: action.reason });
          }
        }
        return;
      }
      if (action.kind === "pull") {
        await this.deps.pullOnce(session);
        action = engine.advanceBatch(run, { kind: "pull" });
        continue;
      }

      const result = await this.deps.pushPendingMutations(
        session,
        () => {
          const status = engine.status();
          return !status.active || status.generation !== run || status.pendingPull;
        },
        { priorityEntryIds: action.priorityEntryIds },
      );
      stale = result.staleMutations ?? [];
      const { hasMore, shouldPullAfterPush, stopReason = null } = result;
      action = engine.advanceBatch(run, { kind: "push", hasMore, shouldPullAfterPush, stopReason });
    }
    if (stale.length && isCurrent(engine, run)) {
      await recoverStaleMutations(this.deps, () => isCurrent(engine, run), session, stale);
    }
  }

  private scheduleSyncRetry(): void {
    if (!this.isActive() || this.timers.has("syncRetry")) {
      return;
    }

    if (this.shouldDeferSyncWork()) {
      this.deps.onSyncDeferred?.();
      return;
    }

    const baseDelay = this.deps.syncRetryBaseDelayMs ?? DEFAULT_SYNC_RETRY_BASE_DELAY_MS;
    const maxDelay = this.deps.syncRetryMaxDelayMs ?? DEFAULT_SYNC_RETRY_MAX_DELAY_MS;
    const retry = this.deps.engine.planRetry({ kind: "sync", baseMs: baseDelay, maxMs: maxDelay });
    this.deps.onRetryScheduled?.(retry);
    this.timers.set("syncRetry", () => {
      const status = this.deps.engine.status();
      if (!status.active || !hasPending(status)) {
        return;
      }

      this.deps.onSyncScheduled?.();
      void this.drain();
    }, retry.delayMs);
  }

  private resetSyncRetry(): void {
    this.deps.engine.dispatch("reset-retry");
    this.timers.clear("syncRetry");
  }

  isActive(): boolean {
    return this.deps.engine.status().active;
  }

  private shouldDeferSyncWork(): boolean {
    return this.deps.shouldDeferSyncWork?.() ?? false;
  }

  /** Return whether the queued work can run immediately. */
  private queue(work: SyncWork): boolean {
    this.deps.engine.dispatch({ kind: "queue", work });
    if (this.shouldDeferSyncWork()) {
      this.deps.onSyncDeferred?.();
      return false;
    }
    this.deps.onSyncScheduled?.();
    return true;
  }

  private handleError(error: unknown): void {
    if (isSyncPausedError(error)) {
      // The same pause can arrive through a session error, pending requests and close.
      if (!this.isActive()) return;
      this.stop();
      this.deps.onError?.(error);
      this.deps.onTerminalStop?.({ type: "sync_paused", error });
      return;
    }
    this.deps.onError?.(error);
  }

  private handleTerminalError(error: unknown): boolean {
    if (isCursorAheadOfServerError(error)) {
      this.stop();
      this.handleError(error);
      this.deps.onTerminalStop?.({ type: "sync_history_mismatch", error });
      return true;
    }
    if (!isRemoteVaultUnavailableError(error)) return false;
    this.stop();
    this.deps.onTerminalStop?.({ type: "remote_vault_unavailable", error });
    void this.deps.onRemoteVaultUnavailable?.(error);
    return true;
  }
}

function hasPending(status: ScheduleStatus) {
  return status.pendingPull || status.pendingPush;
}
