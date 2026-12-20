import { remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import { hostTimers } from "@synch/sync-transport/platform";
import { rejection, SyncRealtimeConnectionError } from "./contracts";
import type { SyncRealtimeClientOptions, SyncSocket, SyncSocketEvents } from "./protocol";

export interface SocketErrors {
  connection(message: string): SyncRealtimeConnectionError;
  server(code: string, message: string): unknown;
}

export interface SocketListeners {
  receive(data: unknown): void;
  disconnected(code: number, reason: string): void;
  failedConnection(): void;
  close(): void;
  heartbeat(): void;
  renew(token?: string): void;
  timeout(id: string, serial: bigint): void;
}

export interface SocketIO {
  errors: SocketErrors;
  connect(session: SocketListeners, signal: AbortSignal): Promise<void | SyncSocketEvents["close"]>;
  send(frame: object): void;
  start(): void;
  scheduleRenewal(delayMs: number): void;
  deadline(id: string, serial: bigint, heartbeat: boolean): (() => void) | undefined;
  detach(): void;
  disconnect(): void;
}

const errors = {
  connection: (message: string) => new SyncRealtimeConnectionError(message),
  server: rejection,
};

export function socketTransport(
  create: () => SyncSocket,
  vaultId: string,
  options: SyncRealtimeClientOptions,
  renewToken: () => Promise<string | undefined>,
): SocketIO {
  let socket: SyncSocket | undefined;
  let session: SocketListeners;
  let signal: AbortSignal;
  const cancel = () => session.close();
  let cancelRenewal: (() => void) | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  const message = (event: SyncSocketEvents["message"]) => session.receive(event.data);
  const error = () => session.failedConnection();
  const close = (event: SyncSocketEvents["close"]) =>
    session.disconnected(event.code, event.reason);
  return {
    errors,
    connect(listener, abort) {
      session = listener;
      signal = abort;
      if (signal.aborted)
        throw new SyncRealtimeConnectionError("sync websocket connection canceled");
      const opened = create();
      socket = opened;
      return waitForOpen(opened, vaultId, signal, cancel, () => {
        opened.addEventListener("message", message);
        opened.addEventListener("error", error);
        opened.addEventListener("close", close);
        signal.addEventListener("abort", cancel);
      });
    },
    send(frame) {
      try {
        if (!socket) throw new SyncRealtimeConnectionError("sync websocket is not connected");
        socket.send(JSON.stringify(frame));
      } catch (cause) {
        if (cause instanceof SyncRealtimeConnectionError) throw cause;
        throw new SyncRealtimeConnectionError(
          cause instanceof Error ? cause.message : String(cause),
          { cause },
        );
      }
    },
    start() {
      signal.removeEventListener("abort", cancel);
      if (interval === undefined && options.heartbeatIntervalMs > 0) {
        interval = hostTimers().setInterval(() => session.heartbeat(), options.heartbeatIntervalMs);
      }
    },
    scheduleRenewal(delayMs) {
      cancelRenewal?.();
      const clock = hostTimers();
      const finish = (token?: string) => {
        if (cancelRenewal !== cancelAttempt) return;
        cancelAttempt();
        session.renew(token);
      };
      let timer = clock.setTimeout(() => {
        // Leave time for a retry even when the token request stalls.
        if (options.requestTimeoutMs > 0)
          timer = clock.setTimeout(finish, options.requestTimeoutMs);
        void renewToken().then(finish, () => finish());
      }, delayMs);
      const cancelAttempt = () => {
        clock.clearTimeout(timer);
        cancelRenewal = undefined;
      };
      cancelRenewal = cancelAttempt;
    },
    deadline(id, serial, heartbeat) {
      const delay = heartbeat ? options.heartbeatTimeoutMs : options.requestTimeoutMs;
      if (delay <= 0) return;
      const timer = hostTimers().setTimeout(() => session.timeout(id, serial), delay);
      return () => hostTimers().clearTimeout(timer);
    },
    detach() {
      cancelRenewal?.();
      signal.removeEventListener("abort", cancel);
      if (interval !== undefined) hostTimers().clearInterval(interval);
      if (!socket) return;
      socket.removeEventListener("message", message);
      socket.removeEventListener("error", error);
      socket.removeEventListener("close", close);
    },
    disconnect() {
      if (socket) closeSocket(socket);
    },
  };
}

function closeSocket(socket: SyncSocket): void {
  try {
    socket.close();
  } catch {
    // The socket is already being torn down.
  }
}

function waitForOpen(
  socket: SyncSocket,
  remoteVaultId: string,
  signal: AbortSignal,
  cancel: () => void,
  attach: () => void,
): Promise<void | SyncSocketEvents["close"]> {
  return new Promise<void | SyncSocketEvents["close"]>((resolve, reject) => {
    const onAbort = () => {
      // Node's ws emits an error when closed during connection. Keep its
      // error and close listeners until either event cleans them up.
      socket.removeEventListener("open", onOpen);
      reject(new SyncRealtimeConnectionError("sync websocket connection canceled"));
      cancel();
    };
    const onOpen = () => {
      cleanup();
      // Attach the session listeners before returning control to the socket.
      try {
        attach();
        resolve();
      } catch (error) {
        reject(
          error instanceof Error
            ? error
            : new SyncRealtimeConnectionError(String(error), { cause: error }),
        );
      }
    };
    const onError = () => {
      cleanup();
      reject(new SyncRealtimeConnectionError("sync websocket connection failed"));
    };
    const onClose = (event: SyncSocketEvents["close"]) => {
      cleanup();
      const unavailable = remoteVaultUnavailableFromWebSocketClose(event, remoteVaultId);
      if (unavailable) reject(unavailable);
      else resolve(event);
    };

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
