import { hostTimers } from "@synch/sync-transport/platform";
import { remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import { isPresenceSelection, type PresenceSelection } from "../presence";
import { isSyncPausedClose } from "../sync-pause";
import type {
  CommitMutationPayload,
  PurgeDeletedEntryPayload,
  RestoreEntryVersionPayload,
  ServerMessage,
  SyncRealtimeCallbacks,
  SyncRealtimeClientOptions,
  SyncRealtimeSession,
  SyncSocket,
  SyncSocketEvents,
} from "./protocol";
import { expectReply, SyncRealtimeConnectionError, SyncRealtimeError } from "./protocol";

// Cloudflare matches the entire JSON frame. Older servers echo this ID normally.
const HEARTBEAT = { type: "heartbeat", requestId: "heartbeat" } as const;

type SocketRequest =
  | { type: "hello"; lastKnownCursor: number }
  | { type: "commit_mutations"; mutations: CommitMutationPayload[] }
  | ({ type: "list_entry_states" } & Parameters<SyncRealtimeSession["listEntryStates"]>[0])
  | ({ type: "list_entry_versions" } & Parameters<SyncRealtimeSession["listEntryVersions"]>[0])
  | ({ type: "list_deleted_entries" } & Parameters<SyncRealtimeSession["listDeletedEntries"]>[0])
  | ({ type: "restore_entry_version" } & RestoreEntryVersionPayload)
  | { type: "restore_entry_versions"; restores: RestoreEntryVersionPayload[] }
  | { type: "purge_deleted_entries"; entries: PurgeDeletedEntryPayload[] }
  | { type: "detach_local_vault" };

type SubscriptionMessage =
  | { type: "watch_storage_status" | "unwatch_storage_status" | "unwatch_presence" | "presence_clear" }
  | { type: "watch_presence"; entryIds: string[] }
  | { type: "presence_update"; entryId: string; selection: PresenceSelection };

type PendingRequest = {
  resolve(message: ServerMessage): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout> | null;
};

export class SyncRealtimeSocketSession {
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private receivedSessionError = false;
  private nextRequestId = 0;

  constructor(
    private readonly socket: SyncSocket,
    private readonly callbacks: SyncRealtimeCallbacks,
    private readonly options: SyncRealtimeClientOptions,
  ) {
    socket.addEventListener("message", this.handleMessage);
    socket.addEventListener("error", this.handleError);
    socket.addEventListener("close", this.handleClose);
  }

  startHeartbeat(): void {
    if (this.options.heartbeatIntervalMs <= 0 || this.heartbeatTimer) {
      return;
    }

    this.heartbeatTimer = hostTimers().setInterval(() => {
      void this.sendHeartbeat();
    }, this.options.heartbeatIntervalMs);
  }

  request(message: SocketRequest): Promise<ServerMessage> {
    return this.sendRequest({ ...message, requestId: `sync-request-${++this.nextRequestId}` });
  }

  private sendRequest(
    message: (SocketRequest & { requestId: string }) | typeof HEARTBEAT,
  ): Promise<ServerMessage> {
    const { requestId } = message;
    const reportConnectionError = message.type === "heartbeat";
    const timeoutMs = message.type === "heartbeat" ? this.options.heartbeatTimeoutMs : this.options.requestTimeoutMs;
    return new Promise<ServerMessage>((resolve, reject) => {
      if (this.closed) {
        reject(new SyncRealtimeConnectionError("sync websocket is not connected"));
        return;
      }

      const timeout =
        timeoutMs > 0
          ? hostTimers().setTimeout(() => {
              if (!this.pendingRequests.has(requestId)) {
                return;
              }

              this.failConnection(
                new SyncRealtimeConnectionError("sync websocket request timed out"),
                reportConnectionError,
              );
            }, timeoutMs)
          : null;
      this.pendingRequests.set(requestId, { resolve, reject, timeout });
      try {
        this.socket.send(JSON.stringify(message));
      } catch (error) {
        this.failConnection(
          new SyncRealtimeConnectionError(toErrorMessage(error), {
            cause: error,
          }),
          reportConnectionError,
        );
      }
    });
  }

  send(message: SubscriptionMessage): void {
    if (this.closed) {
      throw new SyncRealtimeConnectionError("sync websocket is not connected");
    }

    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      const connectionError = new SyncRealtimeConnectionError(toErrorMessage(error), {
        cause: error,
      });
      this.failConnection(connectionError, false);
      throw connectionError;
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.finish();
    closeSocket(this.socket);
  }

  private finish(error: Error = new SyncRealtimeConnectionError(
    "sync websocket closed before the request completed",
  )): void {
    this.closed = true;
    if (this.heartbeatTimer) hostTimers().clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.socket.removeEventListener("message", this.handleMessage);
    this.socket.removeEventListener("error", this.handleError);
    this.socket.removeEventListener("close", this.handleClose);
    this.rejectPending(error);
  }

  private readonly handleMessage = (event: SyncSocketEvents["message"]): void => {
    if (this.closed) {
      return;
    }

    if (typeof event.data !== "string") {
      this.callbacks.onError(new Error("sync websocket returned invalid JSON"));
      return;
    }
    let parsed: ServerMessage;
    try {
      parsed = JSON.parse(event.data) as ServerMessage;
    } catch {
      this.callbacks.onError(new Error("sync websocket returned invalid JSON"));
      return;
    }

    switch (parsed.type) {
      case "cursor_advanced":
        this.callbacks.onCursorAdvanced(parsed.cursor);
        return;
      case "storage_status_updated":
        this.callbacks.onStorageStatusUpdated(parsed.storageStatus);
        return;
      case "policy_updated":
        this.callbacks.onPolicyUpdated(parsed.policy, parsed.storageStatus);
        return;
      case "presence_updated": {
        const { presenceId, entryId, userId, displayName, selection } = parsed;
        if (entryId && userId && typeof displayName === "string" && isPresenceSelection(selection)) {
          this.callbacks.onPresenceUpdated({ presenceId, entryId, userId, displayName, selection });
        }
        return;
      }
      case "presence_cleared":
        this.callbacks.onPresenceCleared(parsed.presenceId);
        return;
      case "presence_availability":
        if (typeof parsed.enabled === "boolean") {
          this.callbacks.onPresenceAvailabilityChanged(parsed.enabled);
        }
        return;
      case "session_error": {
        this.receivedSessionError = true;
        const error = new SyncRealtimeError(parsed.code, parsed.message);
        this.rejectPending(error);
        this.callbacks.onError(error);
        return;
      }
    }

    const request = this.pendingRequests.get(parsed.requestId);
    if (!request) {
      this.callbacks.onError(
        new Error(`sync websocket returned a response for unknown request ${parsed.requestId}`),
      );
      return;
    }

    this.pendingRequests.delete(parsed.requestId);
    this.clearPendingTimeout(request);
    if (
      parsed.type === "commit_rejected" ||
      parsed.type === "commit_mutations_failed" ||
      parsed.type === "entry_states_list_failed" ||
      parsed.type === "entry_versions_list_failed" ||
      parsed.type === "deleted_entries_list_failed" ||
      parsed.type === "entry_restore_failed" ||
      parsed.type === "deleted_entries_purge_failed"
    ) {
      request.reject(new SyncRealtimeError(parsed.code, parsed.message));
      return;
    }

    request.resolve(parsed);
  };

  private readonly handleError = (): void => {
    this.failConnection(
      new SyncRealtimeConnectionError("sync websocket connection failed"),
    );
  };

  private readonly handleClose = (event: SyncSocketEvents["close"]): void => {
    if (this.closed) {
      return;
    }

    const sessionError = syncRealtimeErrorFromCloseEvent(event);
    this.finish(sessionError ?? undefined);
    if (sessionError && !this.receivedSessionError) {
      this.callbacks.onError(sessionError);
    }
    this.callbacks.onClose({
      code: event.code,
      reason: event.reason,
    });
  };

  private async sendHeartbeat(): Promise<void> {
    // A slow reply must keep its original timeout even if another tick fires.
    if (this.pendingRequests.has(HEARTBEAT.requestId)) return;
    try {
      const message = await this.sendRequest(HEARTBEAT);
      expectReply(message, "heartbeat_ack", "heartbeat");
    } catch (error) {
      if (!this.closed) {
        this.failConnection(toConnectionError(error), true);
      }
    }
  }

  private failConnection(error: Error, reportError = true): void {
    if (this.closed) {
      return;
    }

    this.finish(error);
    if (reportError) {
      this.callbacks.onError(error);
    }
    this.callbacks.onClose({
      code: 0,
      reason: error.message,
    });
    closeSocket(this.socket);
  }

  private rejectPending(error: Error): void {
    const pending = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();
    for (const request of pending) {
      this.clearPendingTimeout(request);
      request.reject(error);
    }
  }

  private clearPendingTimeout(request: PendingRequest): void {
    if (request.timeout) {
      hostTimers().clearTimeout(request.timeout);
    }
  }
}

function closeSocket(socket: SyncSocket): void {
  try {
    socket.close();
  } catch {
    // The socket is already being torn down.
  }
}

export async function waitForOpen(
  socket: SyncSocket,
  remoteVaultId: string,
  signal?: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      // Node's ws emits an error when closed during connection. Keep its
      // error and close listeners until either event cleans them up.
      socket.removeEventListener("open", onOpen);
      reject(new SyncRealtimeConnectionError("sync websocket connection canceled"));
      closeSocket(socket);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new SyncRealtimeConnectionError("sync websocket connection failed"));
    };
    const onClose = (event: SyncSocketEvents["close"]) => {
      cleanup();
      reject(
        remoteVaultUnavailableFromWebSocketClose(event, remoteVaultId) ??
        syncRealtimeErrorFromCloseEvent(event) ??
        new SyncRealtimeConnectionError("sync websocket closed before the session started"),
      );
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toConnectionError(error: unknown): SyncRealtimeConnectionError {
  if (error instanceof SyncRealtimeConnectionError) {
    return error;
  }

  return new SyncRealtimeConnectionError(toErrorMessage(error), {
    cause: error,
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function syncRealtimeErrorFromCloseEvent(event: SyncSocketEvents["close"]): SyncRealtimeError | null {
  if (event.code === 1013 && event.reason === "shared sync paused") return new SyncRealtimeError("sharing_suspended", "Shared vault sync is paused until the organization renews Plus");
  if (isSyncPausedClose(event)) {
    return new SyncRealtimeError("sync_paused", "vault sync is temporarily paused for repair");
  }
  if (event.code !== 4409) {
    return null;
  }

  return new SyncRealtimeError(
    "local_vault_replaced",
    event.reason || "connection replaced by a newer sync session for this local vault",
  );
}
