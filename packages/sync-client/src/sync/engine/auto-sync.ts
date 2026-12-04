import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { isSyncPausedError, isSyncPausedClose } from "../remote/sync-pause";
import type { SyncTokenResponse } from "../remote/client";
import type { PresenceSelection } from "../core/presence";
import {
  isRemoteVaultUnavailableError,
  remoteVaultUnavailableFromWebSocketClose,
  type RemoteVaultUnavailableError,
} from "../../remote-vault/unavailable";
import type { PushPendingMutationsOptions, PushPendingMutationsResult, StalePushMutation } from "../push/pipeline";
import { RecoveryPendingDependenciesError } from "./pull-recovery-manifest";
import {
  type SyncRealtimeCallbacks,
  type SyncRealtimeClient,
  SyncRealtimeConnectionError,
  SyncRealtimeError,
  type SyncRealtimeSession,
  type SyncStorageStatus,
  type PresenceUpdatedPush,
} from "../remote/realtime-client";
import type { SyncCursorStore, SyncMutationStore } from "../store/ports";
import { SyncAutoLoopState, type SyncConnectionState } from "./auto-sync-state";
import { SyncSessionSubscriptions } from "./auto-sync-subscriptions";
import { AutoSyncTimers } from "./auto-sync-timers";
import { assertServerCursor, pullWithReadOnlySession, withIsolatedSession } from "./isolated-session";
import type { PullMode } from "./pull-entry-state-internal";

const DEFAULT_PUSH_DEBOUNCE_MS = 100;
const DEFAULT_RECONNECT_DELAY_MS = 3_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_SYNC_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_SYNC_RETRY_MAX_DELAY_MS = 30_000;

export interface SyncAutoLoopDeps {
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => (SyncCursorStore & SyncMutationStore) | null;
  pushPendingMutations: (
    session: SyncRealtimeSession,
    shouldYield: () => boolean,
    options?: PushPendingMutationsOptions,
  ) => Promise<PushPendingMutationsResult>;
  unblockFileSizeBlockedMutations?: (
    session: SyncRealtimeSession,
  ) => Promise<number>;
  isDeferredEntry?: (id: string) => Promise<boolean>;
  hasNewlyIncludedFiles?: () => Promise<boolean>;
  pullOnce: (session: SyncRealtimeSession, mode?: PullMode) => Promise<unknown>;
  recoverEntryStates?: (session: SyncRealtimeSession, entryIds: string[]) => Promise<void>;
  realtimeClient: SyncRealtimeClientLike;
  pushDebounceMs?: number;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  syncRetryBaseDelayMs?: number;
  syncRetryMaxDelayMs?: number;
  shouldDeferSyncWork?: () => boolean;
  onConnectionStateChange?: (state: SyncConnectionState) => void;
  onStorageStatusChange?: (status: SyncStorageStatus | null) => void;
  onPresenceUpdated?: (update: PresenceUpdatedPush) => void;
  onPresenceCleared?: (presenceId: string) => void;
  onPresenceAvailabilityChanged?: (enabled: boolean) => void;
  onPresenceSessionReset?: () => void;
  onSyncScheduled?: () => void;
  onSyncDeferred?: () => void;
  onIdle?: () => void;
  onRetryScheduled?: (input: { attempt: number; delayMs: number }) => void;
  onError?: (error: unknown) => void;
  onTerminalStop?: (reason: SyncTerminalStopReason) => void;
  onRemoteVaultUnavailable?: (error: RemoteVaultUnavailableError) => void | Promise<void>;
  onStorageQuotaExceeded?: () => void | Promise<void>;
}

export type SyncStopScope = "auto-sync" | "all-sessions";

export type SyncTerminalStopReason =
  | { type: "sync_paused"; error: Error }
  | { type: "remote_vault_unavailable"; error: RemoteVaultUnavailableError }
  | { type: "sync_history_mismatch"; error: Error }
  | { type: "storage_quota_exceeded" };

export interface SyncRealtimeClientLike {
  openSession: SyncRealtimeClient["openSession"];
}

type SyncWork = "pull" | "push";

export class SyncAutoLoop {
  private realtimeSession: SyncRealtimeSession | null = null;
  private connectAttempt: { generation: number; promise: Promise<void> } | null = null;
  private connectionGeneration = 0;
  private historyLifetime = new AbortController();
  private historyQueue: Promise<void> | null = null;
  private drainPromise: Promise<void> | null = null;
  private pullOnlyPromise: Promise<void> | null = null;
  private readonly timers = new AutoSyncTimers();
  private reconnectAttempt = 0;
  private syncRetryAttempt = 0;
  private pushPriorityEntryIds: string[] = [];
  private readonly state: SyncAutoLoopState;
  private readonly subscriptions: SyncSessionSubscriptions;
  private readonly pendingWork = new Set<SyncWork>();

  constructor(private readonly deps: SyncAutoLoopDeps) {
    this.state = new SyncAutoLoopState(deps.onConnectionStateChange);
    this.subscriptions = new SyncSessionSubscriptions({
      getSession: () => this.realtimeSession,
      onStorageStatusChange: (status) => this.deps.onStorageStatusChange?.(status),
      onPresenceAvailabilityChanged: (enabled) =>
        this.deps.onPresenceAvailabilityChanged?.(enabled),
      onPresenceSessionReset: () => this.deps.onPresenceSessionReset?.(),
      onError: (error) => this.handleError(error),
    });
  }

  async start(): Promise<boolean> {
    if (this.isActive()) {
      return false;
    }

    this.assertNoPullOnlySession();
    this.state.start();
    await this.ensureRealtimeSession();
    return true;
  }

  stop(scope: SyncStopScope = "all-sessions"): void {
    this.state.stop();
    if (scope === "all-sessions") this.cancelIsolatedHistory();
    this.connectionGeneration += 1;
    const session = this.realtimeSession;
    this.realtimeSession = null;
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
    if (!this.isActive()) {
      return;
    }

    if (this.shouldDeferSyncWork()) {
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
    if (this.isActive() || this.connectAttempt || this.drainPromise || this.historyQueue) {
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

  async ensureRealtimeSession(): Promise<void> {
    const run = this.state.generation;
    if (this.historyQueue) await this.historyQueue;
    while (this.state.isCurrent(run)) {
      // The socket is assigned before initialization finishes. Every caller
      // must join that initialization before treating the session as ready.
      if (!this.connectAttempt && this.realtimeSession) return;
      const attempt = this.connectAttempt ?? {
        generation: this.connectionGeneration,
        promise: this.openRealtimeSession(this.connectionGeneration),
      };
      this.connectAttempt = attempt;
      try {
        await attempt.promise;
      } finally {
        if (this.connectAttempt === attempt) this.connectAttempt = null;
      }
      // A restart can wait for an obsolete attempt, but must then open its own
      // session with fresh credentials. Ordinary failures retain their backoff.
      if (attempt.generation === this.connectionGeneration || this.timers.has("reconnect")) {
        return;
      }
    }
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
    const previous = this.historyQueue ?? this.connectAttempt?.promise;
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
      this.state.start();
    }

    const run = this.state.generation;
    await this.ensureRealtimeSession();
    const session = this.realtimeSession;
    if (!this.state.isCurrent(run) || !session) {
      throw new Error("Sync realtime session is not connected.");
    }

    return await work(session);
  }

  reconnectNow(): void {
    if (!this.isActive()) {
      return;
    }

    this.timers.clear("reconnect");
    this.markRealtimeDisconnected(false);
    void this.ensureRealtimeSession();
  }

  async resumeConnection(): Promise<void> {
    if (!this.isActive()) {
      return;
    }

    this.timers.clear("reconnect");
    await this.ensureRealtimeSession();
  }

  private isCurrentConnection(generation: number): boolean {
    return this.isActive() && generation === this.connectionGeneration;
  }

  private callbacksForConnection(generation: number, vaultId: string): SyncRealtimeCallbacks {
    return guardRealtimeCallbacks(() => this.isCurrentConnection(generation), {
      // Pulls read from the stored cursor to the server's latest snapshot.
      onCursorAdvanced: () => this.requestPull(),
      onStorageStatusUpdated: (status) => {
        this.deps.onStorageStatusChange?.(status);
      },
      onPolicyUpdated: (_policy, storageStatus) => {
        void this.handlePolicyUpdated(storageStatus, generation);
      },
      onPresenceUpdated: (update) => {
        this.deps.onPresenceUpdated?.(update);
      },
      onPresenceCleared: (presenceId) => {
        this.deps.onPresenceCleared?.(presenceId);
      },
      onPresenceAvailabilityChanged: (enabled) => {
        this.subscriptions.setPresenceAvailability(enabled);
      },
      onClose: (event) => {
        if (isSyncPausedClose(event)) {
          this.handleError(new SyncRealtimeError("sync_paused", "vault sync is temporarily paused for repair"));
          return;
        }
        const unavailable = remoteVaultUnavailableFromWebSocketClose(
          event,
          vaultId,
        );
        if (unavailable) {
          this.handleRemoteVaultUnavailable(unavailable);
          return;
        }

        this.markRealtimeDisconnected();
      },
      onError: (error) => {
        if (
          !isRealtimeConnectionError(error) &&
          !isCursorAheadOfServerError(error)
        ) {
          this.handleError(error);
        }
      },
    });
  }

  private async openRealtimeSession(generation: number): Promise<void> {
    const run = this.state.generation;
    let session: SyncRealtimeSession | null = null;
    try {
      this.state.set("connecting");
      const store = this.deps.getSyncStore();
      if (!store) {
        throw new Error("Sync store is not initialized.");
      }

      const token = await this.deps.getSyncToken();
      if (!this.isCurrentConnection(generation)) return;
      const cursor = await store.getCursor();
      if (!this.isCurrentConnection(generation)) return;
      session = await this.deps.realtimeClient.openSession(
        this.deps.getApiBaseUrl(),
        token,
        cursor,
        this.callbacksForConnection(generation, token.vaultId),
      );
      if (!this.isCurrentConnection(generation)) {
        session.close();
        return;
      }

      this.realtimeSession = session;
      assertServerCursor(cursor, session.serverCursor);
      this.reconnectAttempt = 0;
      this.timers.clear("reconnect");
      this.subscriptions.restore(session);
      if (!this.isCurrentConnection(generation)) return;
      await this.unblockFileSizeBlockedMutations(session, run);
      if (!this.isCurrentConnection(generation)) return;
      const needsPull = session.serverCursor > cursor || await this.deps.hasNewlyIncludedFiles?.();
      if (!this.isCurrentConnection(generation)) return;
      if (needsPull) {
        this.pendingWork.add("pull");
        this.reportQueuedWork();
      }
      this.state.set("live");
      if (this.pendingWork.size > 0 && !this.shouldDeferSyncWork()) {
        void this.drain();
      } else if (this.pendingWork.size === 0) {
        this.deps.onIdle?.();
      }
    } catch (error) {
      if (!this.isCurrentConnection(generation)) return;
      // Invalidate callbacks before closing; close may synchronously emit events.
      this.connectionGeneration += 1;
      this.realtimeSession = null;
      if (session) {
        this.subscriptions.disconnect();
        session.close();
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

      if (!isRealtimeConnectionError(error)) {
        this.handleError(error);
      }
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (!this.isActive() || this.timers.has("reconnect")) {
      return;
    }

    this.state.set("reconnect_wait");
    const baseDelay = this.deps.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxDelay = this.deps.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    const delay = Math.min(baseDelay * 2 ** this.reconnectAttempt, maxDelay);
    this.reconnectAttempt += 1;
    this.timers.set("reconnect", () => {
      void this.ensureRealtimeSession();
    }, delay);
  }

  private markRealtimeDisconnected(scheduleReconnect = true): void {
    if (!this.isActive()) {
      return;
    }

    const session = this.realtimeSession;
    this.connectionGeneration += 1;
    this.realtimeSession = null;
    this.subscriptions.disconnect();
    session?.close();
    if (scheduleReconnect) {
      this.scheduleReconnect();
    }
  }

  private async handlePolicyUpdated(storageStatus: SyncStorageStatus, generation: number): Promise<void> {
    this.subscriptions.reportPolicyStorageStatus(storageStatus);

    const session = this.realtimeSession;
    if (!session) {
      return;
    }

    const run = this.state.generation;
    try {
      if (await this.unblockFileSizeBlockedMutations(session, run)) {
        if (!this.shouldDeferSyncWork()) {
          void this.drain();
        }
      }
    } catch (error) {
      if (!this.isCurrentConnection(generation)) return;
      if (!isRealtimeConnectionError(error)) {
        this.handleError(error);
      }
    }
  }

  private async unblockFileSizeBlockedMutations(
    session: SyncRealtimeSession,
    run: number,
  ): Promise<boolean> {
    const unblocked = (await this.deps.unblockFileSizeBlockedMutations?.(session)) ?? 0;
    if (!this.state.isCurrent(run) || unblocked === 0) return false;

    // These changes are already durable. A reconnect within this run must keep
    // their upload notification even when the originating session was replaced.
    this.pendingWork.add("push");
    this.reportQueuedWork();
    return true;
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

    if (
      this.state.isCurrent(run) &&
      this.pendingWork.size === 0 &&
      !this.timers.has("reconnect") &&
      !this.timers.has("syncRetry")
    ) {
      this.state.set("live");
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
    this.state.set("draining");
    while (this.state.isCurrent(run) && this.pendingWork.size > 0) {
      // New notifications stay queued while this batch is in flight.
      const remaining = new Set(this.pendingWork);
      this.pendingWork.clear();
      try {
        await this.ensureRealtimeSession();
        if (!this.state.isCurrent(run)) return;
        const session = this.realtimeSession;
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
    // Recovery can require a local path owner to commit before the next pull.
    const pushFirst = remaining.has("push") && this.pushPriorityEntryIds.length > 0;
    if (remaining.has("pull") && !pushFirst) {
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
    if (result.stopReason === "storage_quota_exceeded") {
      try {
        await this.deps.onStorageQuotaExceeded?.();
      } finally {
        if (this.state.isCurrent(run)) {
          this.stop();
          this.deps.onTerminalStop?.({ type: "storage_quota_exceeded" });
        }
      }
      return;
    }

    if (result.hasMore) this.pendingWork.add("push");
    if (result.shouldPullAfterPush) remaining.add("pull");
    if (remaining.has("pull")) {
      await this.deps.pullOnce(session);
      if (!this.state.isCurrent(run)) return;
      remaining.delete("pull");
    }
    if (result.staleMutations?.length) {
      await this.recoverStaleMutations(run, session, result.staleMutations);
    }
  }

  private async recoverStaleMutations(
    run: number,
    session: SyncRealtimeSession,
    mutations: StalePushMutation[],
  ): Promise<void> {
    let unresolved = await this.unresolvedStaleEntries(mutations);
    if (!this.state.isCurrent(run) || unresolved.length === 0) return;
    if (this.deps.recoverEntryStates) {
      await this.deps.recoverEntryStates(session, unresolved);
      if (!this.state.isCurrent(run)) return;
      unresolved = await this.unresolvedStaleEntries(mutations);
    }
    if (this.state.isCurrent(run) && unresolved.length > 0) {
      // An empty delta is not progress, even if unrelated entries committed.
      throw new SyncRealtimeError(
        "stale_revision",
        "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff.",
      );
    }
  }

  private async unresolvedStaleEntries(
    mutations: StalePushMutation[],
  ): Promise<string[]> {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const unresolved: string[] = [];
    for (const mutation of mutations) {
      const pending = await store.getDirtyEntryMutation(mutation.entryId);
      if (pending && pending.baseRevision <= mutation.baseRevision && !await this.deps.isDeferredEntry?.(mutation.entryId)) {
        unresolved.push(mutation.entryId);
      }
    }
    return unresolved;
  }

  private scheduleSyncRetry(): void {
    if (!this.isActive() || this.timers.has("syncRetry")) {
      return;
    }

    if (this.shouldDeferSyncWork()) {
      this.state.set("live");
      this.deps.onSyncDeferred?.();
      return;
    }

    this.state.set("retry_wait");
    const baseDelay = this.deps.syncRetryBaseDelayMs ?? DEFAULT_SYNC_RETRY_BASE_DELAY_MS;
    const maxDelay = this.deps.syncRetryMaxDelayMs ?? DEFAULT_SYNC_RETRY_MAX_DELAY_MS;
    const delay = Math.min(baseDelay * 2 ** this.syncRetryAttempt, maxDelay);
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

function guardRealtimeCallbacks(
  isCurrent: () => boolean,
  callbacks: SyncRealtimeCallbacks,
): SyncRealtimeCallbacks {
  function guard<Args extends unknown[]>(callback: (...args: Args) => void) {
    return (...args: Args) => {
      if (isCurrent()) callback(...args);
    };
  }

  return {
    onCursorAdvanced: guard(callbacks.onCursorAdvanced.bind(callbacks)),
    onStorageStatusUpdated: guard(callbacks.onStorageStatusUpdated.bind(callbacks)),
    onPolicyUpdated: guard(callbacks.onPolicyUpdated.bind(callbacks)),
    onPresenceUpdated: guard(callbacks.onPresenceUpdated.bind(callbacks)),
    onPresenceCleared: guard(callbacks.onPresenceCleared.bind(callbacks)),
    onPresenceAvailabilityChanged: guard(callbacks.onPresenceAvailabilityChanged.bind(callbacks)),
    onClose: guard(callbacks.onClose.bind(callbacks)),
    onError: guard(callbacks.onError.bind(callbacks)),
  };
}

function isRealtimeConnectionError(error: unknown): boolean {
  return error instanceof SyncRealtimeConnectionError;
}

function isCursorAheadOfServerError(error: unknown): error is SyncRealtimeError {
  return (
    error instanceof SyncRealtimeError && error.code === "cursor_ahead_of_server"
  );
}
