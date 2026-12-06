import { hostTimers } from "@synch/sync-transport/platform";
import { remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import { isPresenceSelection, type PresenceSelection } from "../presence";
import { isSyncPausedClose } from "../sync-pause";
import type {
  CommitMutationPayload,
  PurgeDeletedEntryPayload,
  RestoreEntryVersionPayload,
  RealtimeSessionState,
  SyncPolicy,
  SyncStorageStatus,
  ServerMessage,
  SyncRealtimeCallbacks,
  SyncRealtimeClientOptions,
  SyncRealtimeSession,
  SyncSocket,
  SyncSocketEvents,
} from "./protocol";
import { SyncRealtimeConnectionError, SyncRealtimeError } from "./protocol";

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

type Reply = {
  type: SocketRequest["type"];
  resolve(message: ServerMessage): void;
  reject(error: Error): void;
};

type PendingRequest = {
  reply: Reply | null;
  timeout: ReturnType<typeof setTimeout> | null;
};

export class SyncRealtimeSocketSession {
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private closeError?: Error;
  private reportedCode?: string;
  private nextRequestId = 0;
  readonly state: RealtimeSessionState = {
    storageStatus: { storageUsedBytes: 0, storageLimitBytes: 0 },
    policy: { storageLimitBytes: 0, maxFileSizeBytes: 0 },
  };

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
    // The socket can close between hello_ack and the awaiting continuation.
    if (this.closeError) throw this.closeError;
    if (this.options.heartbeatIntervalMs <= 0 || this.heartbeatTimer !== null) return;
    this.heartbeatTimer = hostTimers().setInterval(() => {
      if (!this.closeError && !this.pendingRequests.has(HEARTBEAT.requestId)) {
        this.sendRequest(HEARTBEAT, null);
      }
    }, this.options.heartbeatIntervalMs);
  }

  request(message: SocketRequest): Promise<ServerMessage> {
    return new Promise((resolve, reject) => {
      if (this.closeError) {
        if (message.type === "hello") throw this.closeError;
        throw new SyncRealtimeConnectionError("sync websocket is not connected");
      }
      this.sendRequest(
        { ...message, requestId: `sync-request-${++this.nextRequestId}` },
        { type: message.type, resolve, reject },
      );
    });
  }

  private sendRequest(
    message: (SocketRequest & { requestId: string }) | typeof HEARTBEAT,
    reply: Reply | null,
  ): void {
    const { requestId } = message;
    const timeoutMs = reply ? this.options.requestTimeoutMs : this.options.heartbeatTimeoutMs;
    // Heartbeats reuse a wire ID. A late timer can only fail its own request.
    const pending: PendingRequest = { reply, timeout: null };
    if (timeoutMs > 0) {
      pending.timeout = hostTimers().setTimeout(() => {
        if (this.pendingRequests.get(requestId) === pending) {
          this.failConnection(new SyncRealtimeConnectionError("sync websocket request timed out"), !reply);
        }
      }, timeoutMs);
    }
    this.pendingRequests.set(requestId, pending);
    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      this.failConnection(toConnectionError(error), !reply);
    }
  }

  send(message: SubscriptionMessage): void {
    if (this.closeError) {
      throw new SyncRealtimeConnectionError("sync websocket is not connected");
    }

    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      const connectionError = toConnectionError(error);
      this.failConnection(connectionError, false);
      throw connectionError;
    }
  }

  close(): void {
    if (this.closeError) {
      return;
    }

    this.finish();
    closeSocket(this.socket);
  }

  private finish(error: Error = new SyncRealtimeConnectionError(
    "sync websocket closed before the request completed",
  )): void {
    this.closeError = error;
    if (this.heartbeatTimer !== null) hostTimers().clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.socket.removeEventListener("message", this.handleMessage);
    this.socket.removeEventListener("error", this.handleError);
    this.socket.removeEventListener("close", this.handleClose);
    this.rejectPending(error);
  }

  private updateStorage(status: SyncStorageStatus, policy: SyncPolicy): Error | null {
    if (!policy) return new Error("sync websocket response is missing its policy");
    const bytes = [status?.storageUsedBytes, policy.storageLimitBytes, policy.maxFileSizeBytes];
    if (bytes.some(value => !Number.isSafeInteger(value) || value < 0)) {
      return new Error("sync websocket returned invalid storage status");
    }
    this.state.policy = policy;
    this.state.storageStatus = {
      storageUsedBytes: status.storageUsedBytes,
      storageLimitBytes: policy.storageLimitBytes,
    };
    return null;
  }

  private readonly handleMessage = (event: SyncSocketEvents["message"]): void => {
    if (this.closeError) {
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
      case "policy_updated": {
        const policy = parsed.type === "policy_updated" ? parsed.policy : this.state.policy;
        const error = this.updateStorage(parsed.storageStatus, policy);
        if (error) return this.callbacks.onError(error);
        if (parsed.type === "policy_updated") this.callbacks.onPolicyUpdated(policy, this.state.storageStatus);
        else this.callbacks.onStorageStatusUpdated(this.state.storageStatus);
        return;
      }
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
        this.reportedCode = parsed.code;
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
    const { reply } = request;
    if (!reply) {
      if (parsed.type !== "heartbeat_ack") {
        this.failConnection(new SyncRealtimeConnectionError("heartbeat did not produce a heartbeat_ack response"));
      }
      return;
    }
    if (reply.type === "hello" && parsed.type === "hello_ack") {
      // Apply the handshake in frame order, before a following policy push.
      const error = this.updateStorage(parsed.storageStatus, parsed.policy);
      if (error) return reply.reject(error);
    }
    if (
      parsed.type === "commit_rejected" ||
      parsed.type === "commit_mutations_failed" ||
      parsed.type === "entry_states_list_failed" ||
      parsed.type === "entry_versions_list_failed" ||
      parsed.type === "deleted_entries_list_failed" ||
      parsed.type === "entry_restore_failed" ||
      parsed.type === "deleted_entries_purge_failed"
    ) {
      reply.reject(new SyncRealtimeError(parsed.code, parsed.message));
      return;
    }

    reply.resolve(parsed);
  };

  private readonly handleError = (): void => {
    this.failConnection(
      new SyncRealtimeConnectionError("sync websocket connection failed"),
    );
  };

  private readonly handleClose = (event: SyncSocketEvents["close"]): void => {
    if (this.closeError) {
      return;
    }

    const sessionError = syncRealtimeErrorFromCloseEvent(event);
    this.finish(sessionError ?? undefined);
    if (sessionError && sessionError.code !== this.reportedCode) {
      this.callbacks.onError(sessionError);
    }
    this.callbacks.onClose({
      code: event.code,
      reason: event.reason,
    });
  };

  private failConnection(error: Error, reportError = true): void {
    if (this.closeError) {
      return;
    }

    this.finish(error);
    try {
      if (reportError) this.callbacks.onError(error);
      this.callbacks.onClose({ code: 0, reason: error.message });
    } finally {
      closeSocket(this.socket);
    }
  }

  private rejectPending(error: Error): void {
    const pending = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();
    for (const request of pending) {
      this.clearPendingTimeout(request);
      // Cancel the heartbeat deadline without inventing a second close reason.
      request.reply?.reject(error);
    }
  }

  private clearPendingTimeout(request: PendingRequest): void {
    if (request.timeout !== null) {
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

export function openSocketSession(
  socket: SyncSocket,
  remoteVaultId: string,
  callbacks: SyncRealtimeCallbacks,
  options: SyncRealtimeClientOptions,
  signal?: AbortSignal,
): Promise<SyncRealtimeSocketSession> {
  return new Promise<SyncRealtimeSocketSession>((resolve, reject) => {
    const onAbort = () => {
      // Node's ws emits an error when closed during connection. Keep its
      // error and close listeners until either event cleans them up.
      socket.removeEventListener("open", onOpen);
      reject(new SyncRealtimeConnectionError("sync websocket connection canceled"));
      closeSocket(socket);
    };
    const onOpen = () => {
      cleanup();
      // Attach the session listeners before returning control to the socket.
      resolve(new SyncRealtimeSocketSession(socket, callbacks, options));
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

  return new SyncRealtimeConnectionError(error instanceof Error ? error.message : String(error), { cause: error });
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
