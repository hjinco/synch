import { hostTimers } from "@synch/sync-transport/platform";
import type { ScheduleStatus } from "../wasm/scheduler-ports";
import { lazyOperations, wasmRuntime } from "../wasm/runtime";
import { isRemoteVaultUnavailableError } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { SyncRealtimeError, type SyncRealtimeSession } from "../remote/realtime/protocol";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { RealtimeConnection } from "./connection";
import type { SyncAutoLoopDeps, SyncStopScope } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { replicaIO, withIsolatedSession } from "./isolated-session";
import { SyncSessionSubscriptions } from "./subscriptions";
import { pendingTask } from "./task";
import { AutoSyncTimers } from "./timers";

const DEFAULT_PUSH_DEBOUNCE_MS = 100;
const DEFAULT_SYNC_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_SYNC_RETRY_MAX_DELAY_MS = 30_000;

export class SyncAutoLoop {
  private readonly connection: RealtimeConnection;
  private readonly sessionTasks = new Set<Promise<unknown>>();
  private disposal?: Promise<void>;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly lifetime = new AbortController();
  private historyLifetime = new AbortController();
  private drainPromise: Promise<void> | null = null;
  private pullOnlyPromise: Promise<void> | null = null;
  private readonly timers = new AutoSyncTimers();
  readonly subscriptions: SyncSessionSubscriptions;

  constructor(private readonly deps: SyncAutoLoopDeps, private readonly schedule = lazyOperations()) {
    this.subscriptions = new SyncSessionSubscriptions(
      deps,
      () => this.connection.session,
      error => this.handleError(error),
    );
    this.connection = new RealtimeConnection(deps, this.schedule, this.timers, this.subscriptions, {
      track: task => this.trackSessionTask(task),
      scheduled: () => this.reportScheduled(),
      onConnected: () => {
        const status = this.schedule().status();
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
    const started = this.schedule().start();
    if (started) await this.ensureRealtimeSession();
    this.refreshPolling();
    return started;
  }

  refreshPolling(): void {
    const polling = this.deps.polling;
    const { active, generation } = this.schedule().status();
    if (!active || !polling?.enabled()) {
      if (this.pollTimer !== null) hostTimers().clearInterval(this.pollTimer);
      this.pollTimer = null;
    } else if (this.pollTimer === null) {
      this.pollTimer = hostTimers().setInterval(() => {
        if (!polling.enabled() || !polling.ready()) return;
        const scan = this.schedule().poll(generation, () => polling.reconcile()).then(changed => {
          if (changed && this.schedule().isCurrent(generation)) polling.notify();
        }, error => polling.onError(error));
        void this.trackSessionTask(scan);
      }, 60_000);
    }
  }

  stop(scope: SyncStopScope = "all-sessions"): void {
    this.schedule().stop();
    this.refreshPolling();
    if (scope === "all-sessions") this.cancelIsolatedHistory();
    const session = this.connection.detach();
    this.timers.clearAll();
    try {
      this.subscriptions.resetPresence();
    } finally {
      session?.close();
    }
  }

  flushDebouncedPush(): void {
    if (!this.isActive() || !this.timers.has("push")) {
      return;
    }

    this.timers.clear("push");
    this.schedule().queue("push");
    this.deps.onSyncScheduled?.();
  }

  async waitForInFlightDrain(): Promise<void> {
    await this.pullOnlyPromise;
    await this.drain();
    while (this.drainPromise) {
      await this.drainPromise;
    }
  }

  private async closeSessions(): Promise<void> {
    this.lifetime.abort();
    try {
      this.stop();
    } finally {
      await Promise.allSettled([
        this.pullOnlyPromise, this.drainPromise, this.connection.connecting, ...this.sessionTasks,
      ]);
    }
  }

  shutdown(release: () => Promise<void>): Promise<void> {
    if (this.disposal) return this.disposal;
    const schedule = this.schedule();
    const { promise, start } = pendingTask();
    this.disposal = promise;
    start(schedule.shutdown(() => this.closeSessions(), release));
    return promise;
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
    const action = this.schedule().localChange(active && this.shouldDeferSyncWork());
    if (action === "ignore") return;
    if (action === "queue") {
      this.deps.onSyncDeferred?.();
      return;
    }

    this.deps.onSyncScheduled?.();
    this.timers.set("push", () => {
      this.schedule().queue("push");
      void this.drain();
    }, this.deps.pushDebounceMs ?? DEFAULT_PUSH_DEBOUNCE_MS);
  }

  async syncNow(): Promise<boolean> {
    const { active, generation } = this.schedule().status();
    if (!active) return false;
    this.timers.clear("push");
    this.deps.onSyncScheduled?.();
    this.schedule().queue("both");
    await this.drain(true);
    const status = this.schedule().status();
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
    const busy = !!(this.connection.connecting || this.drainPromise);
    const running = this.schedule().readOnly(busy, replicaIO(this.deps, this.lifetime.signal));
    this.pullOnlyPromise = running;
    try {
      await running;
    } finally {
      if (this.pullOnlyPromise === running) this.pullOnlyPromise = null;
    }
  }

  requestPull(): void {
    if (!this.isActive()) {
      return;
    }

    this.schedule().queue("pull");
    if (this.reportScheduled()) void this.drain();
  }

  ensureRealtimeSession(): Promise<void> {
    return this.connection.ensureRealtimeSession();
  }

  cancelIsolatedHistory(): void {
    this.historyLifetime.abort();
    this.historyLifetime = new AbortController();
  }

  async withHistorySession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    // A history lookup can finish reading the store after shutdown.
    if (this.schedule().sharedSession()) return this.withRealtimeSession(work);
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");

    const { signal } = this.historyLifetime;
    return wasmRuntime().runSocket(this.schedule(), async () => {
      if (signal.aborted) throw new Error("Sync session was stopped.");
      const cursor = await store.getCursor();
      return withIsolatedSession(this.deps, cursor, work, { signal });
    });
  }

  withRealtimeSession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    return this.trackSessionTask(this.runWithRealtimeSession(work));
  }

  private async runWithRealtimeSession<T>(work: (session: SyncRealtimeSession) => Promise<T>): Promise<T> {
    this.schedule().start();
    const run = this.schedule().status().generation;
    await this.ensureRealtimeSession();
    const session = this.connection.session;
    if (!this.schedule().isCurrent(run) || !session) {
      throw new Error("Sync realtime session is not connected.");
    }

    return await work(session);
  }

  reconnectNow(): void {
    this.connection.reconnectNow();
  }

  async resumeConnection(): Promise<void> {
    await this.connection.resumeConnection();
    this.refreshPolling();
  }

  private async drain(force = false): Promise<void> {
    const status = this.schedule().status();
    const run = status.generation;
    if (
      !status.active ||
      (!force && (this.shouldDeferSyncWork() || this.timers.has("syncRetry")))
    ) {
      return await (this.drainPromise ?? Promise.resolve());
    }
    if (this.drainPromise) {
      await this.drainPromise;
      if (this.schedule().isCurrent(run)) await this.drain(force);
      return;
    }
    if (!hasPending(status)) return;

    const { promise: running, start } = pendingTask();
    this.drainPromise = running;
    start(this.drainUntilIdle(run));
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

  private async drainUntilIdle(run: bigint): Promise<void> {
    const schedule = this.schedule();
    for (;;) {
      await this.runDrainLoop(run);
      if (!schedule.isCurrent(run)) return;
      const retrying = this.timers.has("syncRetry");
      const blocked = this.timers.has("reconnect") ||
        (!retrying && hasPending(schedule.status()) && this.shouldDeferSyncWork());
      const next = schedule.settle(run, retrying, blocked, this.timers.has("push"));
      if (next === "idle") this.deps.onIdle?.();
      if (next !== "continue") return;
    }
  }

  private reportIdle(status = this.schedule().status()): void {
    if (status.liveAndIdle && !hasPending(status) && !this.timers.has("push")) {
      this.deps.onIdle?.();
    }
  }

  private shouldContinueDrain(status = this.schedule().status()): boolean {
    return (
      status.active && hasPending(status) &&
      !this.timers.has("reconnect") &&
      !this.timers.has("syncRetry") &&
      !this.shouldDeferSyncWork()
    );
  }

  private async runDrainLoop(run: bigint): Promise<void> {
    const schedule = this.schedule();
    let session: SyncRealtimeSession | null = null;
    const connected = () => {
      if (!session) throw new Error("Sync realtime session is not connected.");
      return session;
    };
    await schedule.drain(run, {
      connect: async () => {
        await this.ensureRealtimeSession();
        session = this.connection.session;
        return !!session;
      },
      pull: async () => { await this.deps.pullOnce(connected()); },
      push: priorityEntryIds => this.deps.pushPendingMutations(
        connected(), () => schedule.shouldYieldPush(run), { priorityEntryIds },
      ),
      quota: async () => {
        try {
          await this.deps.onStorageQuotaExceeded?.();
        } finally {
          if (schedule.isCurrent(run)) {
            this.stop();
            this.deps.onTerminalStop?.({ type: "storage_quota_exceeded" });
          }
        }
      },
      base: async id => {
        const store = this.deps.getSyncStore();
        if (!store) throw new Error("Sync store is not initialized.");
        return (await store.getDirtyEntryMutation(id))?.baseRevision ?? null;
      },
      deferred: async id => !!await this.deps.isDeferredEntry?.(id),
      recover: async ids => {
        if (!this.deps.recoverEntryStates) return false;
        await this.deps.recoverEntryStates(connected(), ids);
        return true;
      },
      stale: () => new SyncRealtimeError("stale_revision",
        "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
      reset: () => this.timers.clear("syncRetry"),
      terminal: error => this.handleTerminalError(error),
      priority: error => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
      report: error => {
        if (!isRealtimeConnectionError(error) && !(error instanceof DeviceFileRulesChangedError)) {
          this.handleError(error);
        }
      },
      retryState: () => ({
        reconnecting: this.timers.has("reconnect"),
        retrying: this.timers.has("syncRetry"),
        deferred: this.shouldDeferSyncWork(),
        baseMs: this.deps.syncRetryBaseDelayMs ?? DEFAULT_SYNC_RETRY_BASE_DELAY_MS,
        maxMs: this.deps.syncRetryMaxDelayMs ?? DEFAULT_SYNC_RETRY_MAX_DELAY_MS,
      }),
      retry: retry => {
        if (!retry) return this.deps.onSyncDeferred?.();
        this.timers.set("syncRetry", () => {
          if (!schedule.isCurrent(run) || !hasPending(schedule.status())) return;
          this.deps.onSyncScheduled?.();
          void this.drain();
        }, retry.delayMs);
        this.deps.onRetryScheduled?.(retry);
      },
    });
  }

  isActive(): boolean {
    return this.schedule().active();
  }

  private shouldDeferSyncWork(): boolean {
    return this.deps.shouldDeferSyncWork?.() ?? false;
  }

  /** Return whether the queued work can run immediately. */
  private reportScheduled(): boolean {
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
