import { remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import { hostTimers } from "@synch/sync-transport/platform";
import type { RealtimeSession } from "../../bindings.js";
import { type SyncRealtimeCallbacks, SyncRealtimeConnectionError, SyncRealtimeError } from "../../realtime-contracts";
import { wasmRuntime } from "../../wasm";
import type { SyncRealtimeClientOptions, SyncSocket, SyncSocketEvents } from "./protocol";

export interface SocketErrors {
  connection(message: string): SyncRealtimeConnectionError;
  server(code: string, message: string, expected?: number, received?: number): SyncRealtimeError;
}

export interface SocketIO {
  callbacks: SyncRealtimeCallbacks;
  send(frame: object): void;
  start(): void;
  deadline(id: string, serial: bigint, heartbeat: boolean): (() => void) | undefined;
  detach(): void;
  disconnect(): void;
}

const errors = {
  connection: (message: string) => new SyncRealtimeConnectionError(message),
  server: (code: string, message: string, expected?: number, received?: number) =>
    new SyncRealtimeError(code, message, {
      ...(expected === undefined ? {} : { expectedBaseRevision: expected }),
      ...(received === undefined ? {} : { receivedBaseRevision: received }),
    }),
};

function attach(socket: SyncSocket, callbacks: SyncRealtimeCallbacks, options: SyncRealtimeClientOptions): RealtimeSession {
  const { RealtimeSession } = wasmRuntime();
  let interval: ReturnType<typeof setInterval> | undefined;
  const message = (event: SyncSocketEvents["message"]) => session.receive(event.data);
  const error = () => session.failedConnection();
  const close = (event: SyncSocketEvents["close"]) => session.disconnected(event.code, event.reason);
  const session: RealtimeSession = new RealtimeSession({
    callbacks,
    send(frame) {
      try {
        socket.send(JSON.stringify(frame));
      } catch (cause) {
        if (cause instanceof SyncRealtimeConnectionError) throw cause;
        throw new SyncRealtimeConnectionError(cause instanceof Error ? cause.message : String(cause), { cause });
      }
    },
    start() {
      if (interval === undefined && options.heartbeatIntervalMs > 0) {
        interval = hostTimers().setInterval(() => session.heartbeat(), options.heartbeatIntervalMs);
      }
    },
    deadline(id, serial, heartbeat) {
      const delay = heartbeat ? options.heartbeatTimeoutMs : options.requestTimeoutMs;
      if (delay <= 0) return;
      const timer = hostTimers().setTimeout(() => session.timeout(id, serial), delay);
      return () => hostTimers().clearTimeout(timer);
    },
    detach() {
      if (interval !== undefined) hostTimers().clearInterval(interval);
      socket.removeEventListener("message", message);
      socket.removeEventListener("error", error);
      socket.removeEventListener("close", close);
    },
    disconnect: () => closeSocket(socket),
  }, errors);
  socket.addEventListener("message", message);
  socket.addEventListener("error", error);
  socket.addEventListener("close", close);
  return session;
}

function closeSocket(socket: SyncSocket): void {
  try {
    socket.close();
  } catch {
    // The socket is already being torn down.
  }
}

export function socketCloseError(event: SyncSocketEvents["close"], vaultId: string) {
  return remoteVaultUnavailableFromWebSocketClose(event, vaultId) ??
    wasmRuntime().socketCloseError(event.code, event.reason, errors);
}

export function openSocketSession(
  socket: SyncSocket,
  remoteVaultId: string,
  callbacks: SyncRealtimeCallbacks,
  options: SyncRealtimeClientOptions,
  signal?: AbortSignal,
): Promise<RealtimeSession> {
  return new Promise<RealtimeSession>((resolve, reject) => {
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
      try {
        resolve(attach(socket, callbacks, options));
      } catch (error) {
        reject(error instanceof Error ? error : new SyncRealtimeConnectionError(String(error), { cause: error }));
        closeSocket(socket);
      }
    };
    const onError = () => {
      cleanup();
      reject(new SyncRealtimeConnectionError("sync websocket connection failed"));
    };
    const onClose = (event: SyncSocketEvents["close"]) => {
      cleanup();
      reject(
        socketCloseError(event, remoteVaultId) ??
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
