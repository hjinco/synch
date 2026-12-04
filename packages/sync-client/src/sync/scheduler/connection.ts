import {
  isRemoteVaultUnavailableError,
  remoteVaultUnavailableFromWebSocketClose,
  type RemoteVaultUnavailableError,
} from "../../remote-vault/unavailable";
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
import { retryDelay } from "./retry";
import type { SyncWork } from "./scheduling";
import { SyncAutoLoopState } from "./state";
import { SyncSessionSubscriptions } from "./subscriptions";
import { AutoSyncTimers } from "./timers";

const DEFAULT_RECONNECT_DELAY_MS = 3_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;

interface ConnectionHost {
  pendingHistory(): Promise<void> | null;
  queue(work: SyncWork): void;
  hasWork(): boolean;
  reportIdle(): void;
  requestPull(): void;
  shouldDeferSyncWork(): boolean;
  drain(): Promise<void>;
  stop(): void;
  handleError(error: unknown): void;
  handleRemoteVaultUnavailable(error: RemoteVaultUnavailableError): void;
}

export class RealtimeConnection {
  private realtimeSession: SyncRealtimeSession | null = null;
  private connectAttempt: { generation: number; promise: Promise<void> } | null = null;
  private connectionGeneration = 0;
  private reconnectAttempt = 0;

  constructor(
    private readonly deps: Pick<SyncAutoLoopDeps,
      | "getApiBaseUrl" | "getSyncStore" | "getSyncToken" | "realtimeClient"
      | "hasNewlyIncludedFiles" | "unblockFileSizeBlockedMutations"
      | "reconnectDelayMs" | "reconnectMaxDelayMs" | "onTerminalStop"
      | "onPresenceCleared" | "onPresenceUpdated" | "onStorageStatusChange"
    >,
    private readonly state: SyncAutoLoopState,
    private readonly timers: AutoSyncTimers,
    private readonly subscriptions: SyncSessionSubscriptions,
    private readonly host: ConnectionHost,
  ) {}

  get session() { return this.realtimeSession; }
  get connecting() { return this.connectAttempt?.promise; }

  detach(): SyncRealtimeSession | null {
    this.connectionGeneration += 1;
    const session = this.realtimeSession;
    this.realtimeSession = null;
    return session;
  }

  async ensureRealtimeSession(): Promise<void> {
    const run = this.state.generation;
    const history = this.host.pendingHistory();
    if (history) await history;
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

  reconnectNow(): void {
    if (!this.state.isActive()) {
      return;
    }

    this.timers.clear("reconnect");
    this.markRealtimeDisconnected(false);
    void this.ensureRealtimeSession();
  }

  async resumeConnection(): Promise<void> {
    if (!this.state.isActive()) {
      return;
    }

    this.timers.clear("reconnect");
    await this.ensureRealtimeSession();
  }

  private isCurrentConnection(generation: number): boolean {
    return this.state.isActive() && generation === this.connectionGeneration;
  }

  private callbacksForConnection(generation: number, vaultId: string): SyncRealtimeCallbacks {
    return guardRealtimeCallbacks(() => this.isCurrentConnection(generation), {
      // Pulls read from the stored cursor to the server's latest snapshot.
      onCursorAdvanced: () => this.host.requestPull(),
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
          this.host.handleError(new SyncRealtimeError("sync_paused", "vault sync is temporarily paused for repair"));
          return;
        }
        const unavailable = remoteVaultUnavailableFromWebSocketClose(
          event,
          vaultId,
        );
        if (unavailable) {
          this.host.handleRemoteVaultUnavailable(unavailable);
          return;
        }

        this.markRealtimeDisconnected();
      },
      onError: (error) => {
        if (
          !isRealtimeConnectionError(error) &&
          !isCursorAheadOfServerError(error)
        ) {
          this.host.handleError(error);
        }
      },
    });
  }

  private async openRealtimeSession(generation: number): Promise<void> {
    const run = this.state.generation;
    let session: SyncRealtimeSession | null = null;
    try {
      this.state.dispatch("connect");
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
        this.host.queue("pull");
      }
      this.state.dispatch("connected");
      if (this.host.hasWork() && !this.host.shouldDeferSyncWork()) {
        void this.host.drain();
      } else if (!this.host.hasWork()) {
        this.host.reportIdle();
      }
    } catch (error) {
      if (!this.isCurrentConnection(generation)) return;
      // Invalidate callbacks before closing; close may synchronously emit events.
      this.detach();
      if (session) {
        this.subscriptions.disconnect();
        session.close();
      }
      if (isCursorAheadOfServerError(error)) {
        this.host.stop();
        this.host.handleError(error);
        this.deps.onTerminalStop?.({ type: "sync_history_mismatch", error });
        return;
      }

      if (isRemoteVaultUnavailableError(error)) {
        this.host.handleRemoteVaultUnavailable(error);
        return;
      }

      if (!isRealtimeConnectionError(error)) {
        this.host.handleError(error);
      }
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (!this.state.isActive() || this.timers.has("reconnect")) {
      return;
    }

    this.state.dispatch("reconnect");
    const baseDelay = this.deps.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    const maxDelay = this.deps.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    const delay = retryDelay(this.reconnectAttempt, baseDelay, maxDelay);
    this.reconnectAttempt += 1;
    this.timers.set("reconnect", () => {
      void this.ensureRealtimeSession();
    }, delay);
  }

  private markRealtimeDisconnected(scheduleReconnect = true): void {
    if (!this.state.isActive()) {
      return;
    }

    const session = this.detach();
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
        if (!this.host.shouldDeferSyncWork()) {
          void this.host.drain();
        }
      }
    } catch (error) {
      if (!this.isCurrentConnection(generation)) return;
      if (!isRealtimeConnectionError(error)) {
        this.host.handleError(error);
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
    this.host.queue("push");
    return true;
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
