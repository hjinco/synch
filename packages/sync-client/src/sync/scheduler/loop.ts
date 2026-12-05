import { SyncEngine, type SyncWork } from "@synch/sync-engine";
import { isRemoteVaultUnavailableError } from "../../remote-vault/unavailable";
import { RecoveryPendingDependenciesError } from "../pull/manifest/recovery";
import type { StalePushMutation } from "../push/pipeline";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { RealtimeConnection } from "./connection";
import type { SyncAutoLoopDeps, SyncStopScope } from "./contracts";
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
  private historyLifetime = new AbortController();
  private historyQueue: Promise<void> | null = null;
  private drainPromise: Promise<void> | null = null;
  private pullOnlyPromise: Promise<void> | null = null;
  private readonly timers = new AutoSyncTimers();
  private readonly engine: SyncEngine;
  readonly subscriptions: SyncSessionSubscriptions;

  constructor(private readonly deps: SyncAutoLoopDeps) {
    this.engine = deps.engine ?? new SyncEngine();
    this.subscriptions = new SyncSessionSubscriptions(
      deps,
      () => this.connection.session,
      error => this.handleError(error),
    );
    this.connection = new RealtimeConnection(deps, this.engine, this.timers, this.subscriptions, {
      pendingHistory: () => this.historyQueue,
      queue: (work) => this.queue(work),
      onConnected: () => {
        if (this.engine.hasPending() && !this.shouldDeferSyncWork()) void this.drain();
        else if (!this.engine.hasPending()) this.reportIdle();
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
    if (this.isActive()) {
      return false;
    }

    this.assertNoPullOnlySession();
    this.engine.dispatch("start");
    await this.ensureRealtimeSession();
    return true;
  }

  stop(scope: SyncStopScope = "all-sessions"): void {
    this.engine.dispatch("stop");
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
    this.engine.queue("push");
    this.deps.onSyncScheduled?.();
  }

  async waitForInFlightDrain(): Promise<void> {
    await this.pullOnlyPromise;
    await this.drain();
    while (this.drainPromise) {
      await this.drainPromise;
    }
  }

  hasInFlightWork(): boolean {
    return this.pullOnlyPromise !== null || this.drainPromise !== null || this.timers.has("push");
  }

  notifyLocalChange(): void {
    const active = this.isActive();
    const action = this.engine.localChange(active && this.shouldDeferSyncWork());
    if (action === "ignore") return;
    if (action === "queue") {
      this.deps.onSyncDeferred?.();
      return;
    }

    this.deps.onSyncScheduled?.();
    this.timers.set("push", () => {
      this.engine.queue("push");
      void this.drain();
    }, this.deps.pushDebounceMs ?? DEFAULT_PUSH_DEBOUNCE_MS);
  }

  async syncNow(): Promise<boolean> {
    if (!this.isActive()) {
      return false;
    }

    const run = this.engine.generation;
    this.timers.clear("push");
    this.deps.onSyncScheduled?.();
    this.engine.queue("pull");
    this.engine.queue("push");
    await this.drain(true);
    return (
      this.engine.isCurrent(run) &&
      !this.engine.hasPending() &&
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
    this.assertNoPullOnlySession();
    if (this.isActive() || this.connection.connecting || this.drainPromise || this.historyQueue) {
      throw new Error(
        "Pull-only sync requires the auto-sync loop and all in-flight sync work to be stopped.",
      );
    }

    const running = pullWithReadOnlySession(this.deps);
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

  async withRealtimeSession<T>(
    work: (session: SyncRealtimeSession) => Promise<T>,
  ): Promise<T> {
    this.assertNoPullOnlySession();
    if (!this.isActive()) {
      this.engine.dispatch("start");
    }

    const run = this.engine.generation;
    await this.ensureRealtimeSession();
    const session = this.connection.session;
    if (!this.engine.isCurrent(run) || !session) {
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
    const run = this.engine.generation;
    if (
      !this.isActive() ||
      (!force && (this.shouldDeferSyncWork() || this.timers.has("syncRetry")))
    ) {
      return await (this.drainPromise ?? Promise.resolve());
    }
    if (this.drainPromise) {
      await this.drainPromise;
      if (this.engine.isCurrent(run)) await this.drain(force);
      return;
    }
    if (!this.engine.hasPending()) {
      return;
    }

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
    await this.runDrainLoop(run);
    while (this.engine.isCurrent(run) && this.shouldContinueDrain()) {
      await this.runDrainLoop(run);
    }

    if (!this.engine.isCurrent(run)) return;
    this.engine.dispatch(this.timers.has("syncRetry") ? "retry" : "idle");
    this.reportIdle();
  }

  private reportIdle(): void {
    if (this.engine.isLiveAndIdle() && !this.engine.hasPending() && !this.timers.has("push")) {
      this.deps.onIdle?.();
    }
  }

  private shouldContinueDrain(): boolean {
    return (
      this.isActive() &&
      this.engine.hasPending() &&
      !this.timers.has("reconnect") &&
      !this.timers.has("syncRetry") &&
      !this.shouldDeferSyncWork()
    );
  }

  private async runDrainLoop(run: number): Promise<void> {
    this.engine.dispatch("drain");
    while (this.engine.isCurrent(run) && this.engine.hasPending()) {
      this.engine.beginBatch();
      try {
        await this.ensureRealtimeSession();
        if (!this.engine.isCurrent(run)) return;
        const session = this.connection.session;
        if (!session) {
          this.engine.requeue();
          if (!this.timers.has("reconnect")) this.scheduleSyncRetry();
          return;
        }
        await this.runBatch(run, session);
        if (!this.engine.isCurrent(run)) return;
        this.resetSyncRetry();
      } catch (error) {
        if (!this.engine.isCurrent(run)) return;
        if (this.handleTerminalError(error)) return;
        this.engine.requeue(error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined);
        if (!isRealtimeConnectionError(error) && !(error instanceof DeviceFileRulesChangedError)) {
          this.handleError(error);
        }
        this.scheduleSyncRetry();
        return;
      }
    }
  }

  private async runBatch(run: number, session: SyncRealtimeSession): Promise<void> {
    let stale: StalePushMutation[] = [];
    while (this.engine.isCurrent(run)) {
      const action = this.engine.nextWork();
      if (!action) break;
      if (action.kind === "pull") {
        await this.deps.pullOnce(session);
        this.engine.applyResult(run, { kind: "pull" });
        continue;
      }

      const result = await this.deps.pushPendingMutations(
        session,
        () => !this.engine.isCurrent(run) || this.engine.hasPending("pull"),
        { priorityEntryIds: action.priorityEntryIds },
      );
      if (!this.engine.isCurrent(run)) return;
      const { hasMore, shouldPullAfterPush, stopReason } = result;
      const stop = this.engine.applyResult(run, { kind: "push", hasMore, shouldPullAfterPush, stopReason });
      if (stop) {
        try {
          await this.deps.onStorageQuotaExceeded?.();
        } finally {
          if (this.engine.isCurrent(run)) {
            this.stop();
            this.deps.onTerminalStop?.({ type: stop });
          }
        }
        return;
      }
      stale = result.staleMutations ?? [];
    }
    if (this.engine.isCurrent(run) && stale.length) {
      await recoverStaleMutations(this.deps, () => this.engine.isCurrent(run), session, stale);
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
    const retry = this.engine.nextRetry(baseDelay, maxDelay);
    this.deps.onRetryScheduled?.(retry);
    this.timers.set("syncRetry", () => {
      if (!this.isActive() || !this.engine.hasPending()) {
        return;
      }

      this.deps.onSyncScheduled?.();
      void this.drain();
    }, retry.delayMs);
  }

  private resetSyncRetry(): void {
    this.engine.resetRetry();
    this.timers.clear("syncRetry");
  }

  isActive(): boolean {
    return this.engine.isActive();
  }

  private shouldDeferSyncWork(): boolean {
    return this.deps.shouldDeferSyncWork?.() ?? false;
  }

  /** Return whether the queued work can run immediately. */
  private queue(work: SyncWork): boolean {
    this.engine.queue(work);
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
