import type { SyncWork } from "./types";
import type { Operations } from "../wasm/bindings.js";
import { remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import {
  SyncRealtimeError,
  type SyncRealtimeCallbacks,
  type SyncRealtimeSession,
  type SyncStorageStatus,
} from "../remote/realtime/protocol";
import { isSyncPausedClose } from "../remote/sync-pause";
import type { SyncAutoLoopDeps } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { assertServerCursor } from "./isolated-session";
import { SyncSessionSubscriptions } from "./subscriptions";
import { AutoSyncTimers } from "./timers";
import { pendingTask } from "./task";

const DEFAULT_RECONNECT_DELAY_MS = 3_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;

interface ConnectionHost {
  pendingHistory(): Promise<void> | null;
  track(task: Promise<void>): Promise<void>;
  queue(work: SyncWork): void;
  onConnected(): void;
  requestPull(): void;
  drainUnlessDeferred(): void;
  handleTerminalError(error: unknown): boolean;
  handleError(error: unknown): void;
}

export class RealtimeConnection {
  private realtimeSession: SyncRealtimeSession | null = null;
  private connectAttempt: { signal: AbortSignal; promise: Promise<void> } | null = null;
  private lifetime = new AbortController();

  constructor(
    private readonly deps: Pick<SyncAutoLoopDeps,
      | "getApiBaseUrl" | "getSyncStore" | "getSyncToken" | "realtimeClient"
      | "hasNewlyIncludedFiles" | "unblockFileSizeBlockedMutations"
      | "reconnectDelayMs" | "reconnectMaxDelayMs"
      | "onConnectionStateChange" | "onPresenceCleared" | "onPresenceUpdated" | "onStorageStatusChange"
    >,
    private readonly schedule: () => Operations,
    private readonly timers: AutoSyncTimers,
    private readonly subscriptions: SyncSessionSubscriptions,
    private readonly host: ConnectionHost,
  ) {}

  private dispatch(event: "connect" | "connected" | "reconnect") {
    const notify = this.schedule().dispatch(event);
    if (notify) this.deps.onConnectionStateChange?.(notify);
  }

  get session() { return this.realtimeSession; }
  get connecting() { return this.connectAttempt?.promise; }

  detach(): SyncRealtimeSession | null {
    const lifetime = this.lifetime;
    const session = this.realtimeSession;
    this.lifetime = new AbortController();
    this.realtimeSession = null;
    lifetime.abort();
    return session;
  }

  async ensureRealtimeSession(): Promise<void> {
    const run = this.schedule().status().generation;
    const history = this.host.pendingHistory();
    if (history) await history;
    while (this.schedule().isCurrent(run)) {
      // The socket is assigned before initialization finishes. Every caller
      // must join that initialization before treating the session as ready.
      let attempt = this.connectAttempt;
      if (!attempt) {
        if (this.realtimeSession) return;
        const { promise, start } = pendingTask();
        attempt = this.connectAttempt = { signal: this.lifetime.signal, promise };
        start(this.openRealtimeSession(attempt.signal));
      }
      try {
        await attempt.promise;
      } finally {
        if (this.connectAttempt === attempt) this.connectAttempt = null;
      }
      // A restart can wait for an obsolete attempt, but must then open its own
      // session with fresh credentials. Ordinary failures retain their backoff.
      if (!attempt.signal.aborted || this.timers.has("reconnect")) {
        return;
      }
    }
  }

  reconnectNow(): void {
    if (!this.schedule().active()) {
      return;
    }

    this.timers.clear("reconnect");
    this.markRealtimeDisconnected(false);
    void this.ensureRealtimeSession();
  }

  async resumeConnection(): Promise<void> {
    if (!this.schedule().active()) {
      return;
    }

    this.timers.clear("reconnect");
    await this.ensureRealtimeSession();
  }

  private isCurrentConnection(signal: AbortSignal): boolean {
    return !signal.aborted && this.schedule().active();
  }

  private callbacksForConnection(signal: AbortSignal, vaultId: string): SyncRealtimeCallbacks {
    const guard = <Args extends unknown[]>(callback: (...args: Args) => void) =>
      (...args: Args) => {
        if (this.isCurrentConnection(signal)) callback(...args);
      };

    return {
      // Pulls read from the stored cursor to the server's latest snapshot.
      onCursorAdvanced: guard(() => this.host.requestPull()),
      onStorageStatusUpdated: guard(status => this.deps.onStorageStatusChange?.(status)),
      onPolicyUpdated: guard((_policy, status) => {
        void this.host.track(this.handlePolicyUpdated(status, signal));
      }),
      onPresenceUpdated: guard(update => this.deps.onPresenceUpdated?.(update)),
      onPresenceCleared: guard(id => this.deps.onPresenceCleared?.(id)),
      onPresenceAvailabilityChanged: guard(enabled => this.subscriptions.setPresenceAvailability(enabled)),
      onClose: guard(event => {
        if (isSyncPausedClose(event)) {
          this.host.handleError(new SyncRealtimeError("sync_paused", "vault sync is temporarily paused for repair"));
          return;
        }
        const unavailable = remoteVaultUnavailableFromWebSocketClose(event, vaultId);
        if (unavailable && this.host.handleTerminalError(unavailable)) return;

        this.markRealtimeDisconnected();
      }),
      onError: guard(error => {
        if (
          !isRealtimeConnectionError(error) &&
          !isCursorAheadOfServerError(error)
        ) {
          this.host.handleError(error);
        }
      }),
    };
  }

  private async openRealtimeSession(signal: AbortSignal): Promise<void> {
    const run = this.schedule().status().generation;
    let session: SyncRealtimeSession | null = null;
    try {
      this.dispatch("connect");
      if (!this.isCurrentConnection(signal)) return;
      const store = this.deps.getSyncStore();
      if (!store) {
        throw new Error("Sync store is not initialized.");
      }

      const token = await this.deps.getSyncToken();
      if (!this.isCurrentConnection(signal)) return;
      const cursor = await store.getCursor();
      if (!this.isCurrentConnection(signal)) return;
      session = await this.deps.realtimeClient.openSession(
        this.deps.getApiBaseUrl(),
        token,
        cursor,
        this.callbacksForConnection(signal, token.vaultId),
        signal,
      );
      if (!this.isCurrentConnection(signal)) {
        session.close();
        return;
      }

      this.realtimeSession = session;
      assertServerCursor(cursor, session.serverCursor);
      this.schedule().resetReconnect();
      this.timers.clear("reconnect");
      this.subscriptions.restore(session);
      if (!this.isCurrentConnection(signal)) return;
      await this.unblockFileSizeBlockedMutations(session, run);
      if (!this.isCurrentConnection(signal)) return;
      const needsPull = session.serverCursor > cursor || await this.deps.hasNewlyIncludedFiles?.();
      if (!this.isCurrentConnection(signal)) return;
      if (needsPull) {
        this.host.queue("pull");
      }
      if (!this.isCurrentConnection(signal)) return;
      this.dispatch("connected");
      if (this.isCurrentConnection(signal)) this.host.onConnected();
    } catch (error) {
      if (!this.isCurrentConnection(signal)) return;
      // Invalidate callbacks before closing; close may synchronously emit events.
      this.detach();
      if (session) {
        this.subscriptions.disconnect();
        session.close();
      }
      if (!this.schedule().isCurrent(run) || this.host.handleTerminalError(error)) return;
      if (!isRealtimeConnectionError(error)) {
        this.host.handleError(error);
      }
      this.scheduleReconnect(run);
    }
  }

  private scheduleReconnect(run: bigint): void {
    if (!this.schedule().isCurrent(run) || this.timers.has("reconnect")) {
      return;
    }

    const baseDelay = this.deps.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxDelay = this.deps.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    const delay = this.schedule().nextReconnect(baseDelay, maxDelay);
    this.timers.set("reconnect", () => {
      void this.ensureRealtimeSession();
    }, delay);
    this.dispatch("reconnect");
  }

  private markRealtimeDisconnected(scheduleReconnect = true): void {
    if (!this.schedule().active()) {
      return;
    }

    const run = this.schedule().status().generation;
    const session = this.detach();
    this.subscriptions.disconnect();
    session?.close();
    if (scheduleReconnect) {
      this.scheduleReconnect(run);
    }
  }

  private async handlePolicyUpdated(storageStatus: SyncStorageStatus, signal: AbortSignal): Promise<void> {
    this.subscriptions.reportPolicyStorageStatus(storageStatus);

    const session = this.realtimeSession;
    if (!session) {
      return;
    }

    const run = this.schedule().status().generation;
    try {
      if (await this.unblockFileSizeBlockedMutations(session, run)) {
        this.host.drainUnlessDeferred();
      }
    } catch (error) {
      if (!this.isCurrentConnection(signal)) return;
      if (!isRealtimeConnectionError(error)) {
        this.host.handleError(error);
      }
    }
  }

  private async unblockFileSizeBlockedMutations(
    session: SyncRealtimeSession,
    run: bigint,
  ): Promise<boolean> {
    const unblocked = (await this.deps.unblockFileSizeBlockedMutations?.(session)) ?? 0;
    if (!this.schedule().isCurrent(run) || unblocked === 0) return false;

    // These changes are already durable. A reconnect within this run must keep
    // their upload notification even when the originating session was replaced.
    this.host.queue("push");
    return true;
  }

}
