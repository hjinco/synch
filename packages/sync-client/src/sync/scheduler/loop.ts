import { isRemoteVaultUnavailableError, type RemoteVaultUnavailableError } from "../../remote-vault/unavailable";
import { RecoveryPendingDependenciesError } from "../pull/manifest/recovery";
import type { PresenceSelection } from "../remote/presence";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { RealtimeConnection } from "./connection";
import type { SyncAutoLoopDeps, SyncStopScope } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { pullWithReadOnlySession, withIsolatedSession } from "./isolated-session";
import { retryDelay } from "./retry";
import { afterPush, nextWork, scheduleLocalChange, type SyncWork } from "./scheduling";
import { recoverStaleMutations } from "./stale";
import { SyncAutoLoopState } from "./state";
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
  private syncRetryAttempt = 0;
  private pushPriorityEntryIds: string[] = [];
  private readonly state: SyncAutoLoopState;
  private readonly subscriptions: SyncSessionSubscriptions;
  private readonly pendingWork = new Set<SyncWork>();

  constructor(private readonly deps: SyncAutoLoopDeps) {
    this.state = new SyncAutoLoopState(deps.onConnectionStateChange);
    this.subscriptions = new SyncSessionSubscriptions({
      getSession: () => this.connection.session,
      onStorageStatusChange: (status) => this.deps.onStorageStatusChange?.(status),
      onPresenceAvailabilityChanged: (enabled) =>
        this.deps.onPresenceAvailabilityChanged?.(enabled),
      onPresenceSessionReset: () => this.deps.onPresenceSessionReset?.(),
      onError: (error) => this.handleError(error),
    });
    this.connection = new RealtimeConnection(deps, this.state, this.timers, this.subscriptions, {
      pendingHistory: () => this.historyQueue,
      queue: (work) => {
        this.pendingWork.add(work);
        this.reportQueuedWork();
      },
      hasWork: () => this.pendingWork.size > 0,
      reportIdle: () => this.reportIdle(),
      requestPull: () => this.requestPull(),
      shouldDeferSyncWork: () => this.shouldDeferSyncWork(),
      drain: () => this.drain(),
      stop: () => this.stop(),
      handleError: (error) => this.handleError(error),
      handleRemoteVaultUnavailable: (error) => this.handleRemoteVaultUnavailable(error),
    });
  }

  async start(): Promise<boolean> {
    if (this.isActive()) {
      return false;
    }

    this.assertNoPullOnlySession();
    this.state.dispatch("start");
    await this.ensureRealtimeSession();
    return true;
  }

  stop(scope: SyncStopScope = "all-sessions"): void {
    this.state.dispatch("stop");
    if (scope === "all-sessions") this.cancelIsolatedHistory();
    const session = this.connection.detach();
    this.pendingWork.clear();
    this.pushPriorityEntryIds = [];
    this.timers.clearAll();
    this.subscriptions.resetPresence();
    session?.close();
  }

  flushDebouncedPush(): void {
    if (!this.isActive() || !this.timers.has("push")) {
      return;
    }

    this.timers.clear("push");
    this.pendingWork.add("push");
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
    const action = scheduleLocalChange(active, active && this.shouldDeferSyncWork());
    if (action === "ignore") return;
    if (action === "queue") {
      this.pendingWork.add("push");
      this.deps.onSyncDeferred?.();
      return;
    }

    this.deps.onSyncScheduled?.();
    this.timers.set("push", () => {
      this.pendingWork.add("push");
      void this.drain();
    }, this.deps.pushDebounceMs ?? DEFAULT_PUSH_DEBOUNCE_MS);
  }

  async syncNow(): Promise<boolean> {
    if (!this.isActive()) {
      return false;
    }

    const run = this.state.generation;
    this.timers.clear("push");
    this.deps.onSyncScheduled?.();
    this.pendingWork.add("pull");
    this.pendingWork.add("push");
    await this.drain(true);
    return (
      this.state.isCurrent(run) &&
      this.pendingWork.size === 0 &&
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

    this.pendingWork.add("pull");
    if (this.shouldDeferSyncWork()) {
      this.deps.onSyncDeferred?.();
      return;
    }
    this.deps.onSyncScheduled?.();
    void this.drain();
  }

  setStorageStatusWatching(enabled: boolean): void {
    this.subscriptions.setStorageStatusWatching(enabled);
  }

  setPresenceWatching(enabled: boolean): void {
    this.subscriptions.setPresenceWatching(enabled);
  }

  setPresenceWatchEntryIds(entryIds: string[]): void {
    this.subscriptions.setPresenceWatchEntryIds(entryIds);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    this.subscriptions.updatePresence(entryId, selection);
  }

  clearPresence(): void {
    this.subscriptions.clearPresence();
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
      this.state.dispatch("start");
    }

    const run = this.state.generation;
    await this.ensureRealtimeSession();
    const session = this.connection.session;
    if (!this.state.isCurrent(run) || !session) {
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
    const run = this.state.generation;
    if (
      !this.isActive() ||
      (!force && (this.shouldDeferSyncWork() || this.timers.has("syncRetry")))
    ) {
      return await (this.drainPromise ?? Promise.resolve());
    }
    if (this.drainPromise) {
      await this.drainPromise;
      if (this.state.isCurrent(run)) await this.drain(force);
      return;
    }
    if (this.pendingWork.size === 0) {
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
    while (this.state.isCurrent(run) && this.shouldContinueDrain()) {
      await this.runDrainLoop(run);
    }

    if (!this.state.isCurrent(run)) return;
    this.state.dispatch(this.timers.has("syncRetry") ? "retry" : "idle");
    this.reportIdle();
  }

  private reportIdle(): void {
    if (this.state.isLiveAndIdle() && this.pendingWork.size === 0 && !this.timers.has("push")) {
      this.deps.onIdle?.();
    }
  }

  private shouldContinueDrain(): boolean {
    return (
      this.isActive() &&
      this.pendingWork.size > 0 &&
      !this.timers.has("reconnect") &&
      !this.timers.has("syncRetry") &&
      !this.shouldDeferSyncWork()
    );
  }

  private async runDrainLoop(run: number): Promise<void> {
    this.state.dispatch("drain");
    while (this.state.isCurrent(run) && this.pendingWork.size > 0) {
      // New notifications stay queued while this batch is in flight.
      const remaining = new Set(this.pendingWork);
      this.pendingWork.clear();
      try {
        await this.ensureRealtimeSession();
        if (!this.state.isCurrent(run)) return;
        const session = this.connection.session;
        if (!session) {
          for (const work of remaining) this.pendingWork.add(work);
          if (!this.timers.has("reconnect")) this.scheduleSyncRetry();
          return;
        }
        await this.runBatch(run, session, remaining);
        if (!this.state.isCurrent(run)) return;
        this.resetSyncRetry();
      } catch (error) {
        if (!this.state.isCurrent(run)) return;
        if (error instanceof RecoveryPendingDependenciesError) {
          this.pushPriorityEntryIds = error.entryIds;
          remaining.add("push");
        }
        if (isCursorAheadOfServerError(error)) {
          this.stop();
          this.handleError(error);
          this.deps.onTerminalStop?.({ type: "sync_history_mismatch", error });
          return;
        }

        if (isRemoteVaultUnavailableError(error)) {
          this.handleRemoteVaultUnavailable(error);
          return;
        }

        for (const work of remaining) this.pendingWork.add(work);
        if (!isRealtimeConnectionError(error) && !(error instanceof DeviceFileRulesChangedError)) {
          this.handleError(error);
        }
        this.scheduleSyncRetry();
        return;
      }
    }
  }

  private async runBatch(
    run: number,
    session: SyncRealtimeSession,
    remaining: Set<SyncWork>,
  ): Promise<void> {
    if (nextWork(remaining, this.pushPriorityEntryIds.length > 0) === "pull") {
      await this.deps.pullOnce(session);
      if (!this.state.isCurrent(run)) return;
      remaining.delete("pull");
    }

    if (!remaining.has("push")) return;
    const result = await this.deps.pushPendingMutations(
      session,
      () => !this.state.isCurrent(run) || this.pendingWork.has("pull"),
      { priorityEntryIds: this.pushPriorityEntryIds },
    );
    if (!this.state.isCurrent(run)) return;
    remaining.delete("push");
    if (!result.hasMore) this.pushPriorityEntryIds = [];
    const next = afterPush(remaining.has("pull"), result);
    if (next.kind === "stop") {
      try {
        await this.deps.onStorageQuotaExceeded?.();
      } finally {
        if (this.state.isCurrent(run)) {
          this.stop();
          this.deps.onTerminalStop?.({ type: next.reason });
        }
      }
      return;
    }

    if (next.queuePush) this.pendingWork.add("push");
    if (next.pullNow) {
      remaining.add("pull");
      await this.deps.pullOnce(session);
      if (!this.state.isCurrent(run)) return;
      remaining.delete("pull");
    }
    if (result.staleMutations?.length) {
      await recoverStaleMutations(this.deps, () => this.state.isCurrent(run), session, result.staleMutations);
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
    const delay = retryDelay(this.syncRetryAttempt, baseDelay, maxDelay);
    this.syncRetryAttempt += 1;
    this.deps.onRetryScheduled?.({
      attempt: this.syncRetryAttempt,
      delayMs: delay,
    });
    this.timers.set("syncRetry", () => {
      if (!this.isActive() || this.pendingWork.size === 0) {
        return;
      }

      this.deps.onSyncScheduled?.();
      void this.drain();
    }, delay);
  }

  private resetSyncRetry(): void {
    this.syncRetryAttempt = 0;
    this.timers.clear("syncRetry");
  }

  isActive(): boolean {
    return this.state.isActive();
  }

  private shouldDeferSyncWork(): boolean {
    return this.deps.shouldDeferSyncWork?.() ?? false;
  }

  private reportQueuedWork(): void {
    if (this.shouldDeferSyncWork()) {
      this.deps.onSyncDeferred?.();
    } else {
      this.deps.onSyncScheduled?.();
    }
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

  private handleRemoteVaultUnavailable(error: RemoteVaultUnavailableError): void {
    this.stop();
    this.deps.onTerminalStop?.({ type: "remote_vault_unavailable", error });
    void this.deps.onRemoteVaultUnavailable?.(error);
  }
}
