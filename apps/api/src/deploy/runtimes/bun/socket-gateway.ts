import type { ServerWebSocket } from "bun";

import { shouldReplaceSocketSession, type SocketSession } from "../../../server/engine";
import {
  SocketBroadcaster,
  type ServerControlMessage,
  type SocketGateway,
} from "../../../server/modules/sync";

export type BunSocketState = {
  readonly connectionId: string;
  session: SocketSession;
  drain?: PromiseWithResolvers<boolean>;
};
type Socket = Pick<
  ServerWebSocket<BunSocketState>,
  "data" | "readyState" | "send" | "close" | "terminate" | "getBufferedAmount"
>;

function settleDrain({ data }: Socket, sent: boolean) {
  data.drain?.resolve(sent);
  data.drain = undefined;
}

/** Bun socket adapter; application code sees only opaque connection IDs. */
export class BunSocketGateway extends SocketBroadcaster<Socket> implements SocketGateway {
  private readonly sockets = new Map<string, Socket>();

  registerSocket(socket: Socket): void {
    this.sockets.set(socket.data.connectionId, socket);
    this.closeSupersededSockets(socket);
  }

  socketCount(): number {
    return this.sockets.size;
  }

  unregisterSocket(socket: Socket): void {
    this.sockets.delete(socket.data.connectionId);
    settleDrain(socket, false);
  }

  handleDrain(socket: Socket): void {
    if (socket.data.drain && socket.getBufferedAmount() === 0) settleDrain(socket, true);
  }

  attachSocketSession(connectionId: string, session: SocketSession): void {
    const socket = this.sockets.get(connectionId);
    if (socket) socket.data.session = session;
  }

  readSocketSession(connectionId: string): SocketSession | null {
    const socket = this.sockets.get(connectionId);
    return socket?.readyState === WebSocket.OPEN ? socket.data.session : null;
  }

  listSocketSessions() {
    return [...this.sockets.values()]
      .filter((socket) => socket.readyState === WebSocket.OPEN)
      .map((socket) => ({
        connectionId: socket.data.connectionId,
        session: socket.data.session,
        close: (code: number, reason: string) => this.closeNativeSocket(socket, code, reason),
      }));
  }

  sendSocketMessage(connectionId: string, message: ServerControlMessage): boolean {
    const socket = this.sockets.get(connectionId);
    return socket ? this.trySend(socket, JSON.stringify(message)) : false;
  }

  async sendSocketBinary(connectionId: string, frame: ArrayBuffer, signal: AbortSignal) {
    const socket = this.sockets.get(connectionId);
    if (!socket || signal.aborted || !this.canSend(socket)) return false;
    const sent = this.send(socket, frame);
    if (sent !== -1) return sent > 0;

    // Bun accepted the frame into the socket buffer. Keep the transfer
    // slot until every queued frame drains, or discard all on abort.
    const drain = (socket.data.drain ??= Promise.withResolvers<boolean>());
    const abort = () => {
      // A drain can finish before the listener is removed in the next microtask.
      if (socket.data.drain !== drain) return;
      settleDrain(socket, false);
      socket.terminate();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await drain.promise;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  protected socketsForBroadcast() {
    return this.sockets.values();
  }

  protected connectionIdFor(socket: Socket) {
    return socket.data.connectionId;
  }

  protected sessionForBroadcast(socket: Socket) {
    return socket.data.session;
  }

  closeSocket(connectionId: string, code: number, reason: string): void {
    const socket = this.sockets.get(connectionId);
    if (socket) this.closeNativeSocket(socket, code, reason);
  }

  closeAllSockets(code: number, reason: string): void {
    for (const socket of this.sockets.values()) this.closeNativeSocket(socket, code, reason);
  }

  private closeSupersededSockets(current: Socket): void {
    for (const [id, socket] of this.sockets) {
      if (
        socket === current ||
        !shouldReplaceSocketSession(socket.data.session, current.data.session)
      )
        continue;
      this.sendSocketMessage(id, {
        type: "session_error",
        code: "local_vault_replaced",
        message: "connection replaced by a newer sync session for this local vault",
      });
      this.closeNativeSocket(socket, 4409, "superseded by newer connection");
    }
  }

  private canSend(socket: Socket): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (!(socket.data.session.authExpiresAt > Date.now())) {
      this.closeNativeSocket(socket, 1012, "refresh sync credentials");
      return false;
    }
    return true;
  }

  protected trySend(socket: Socket, encoded: string): boolean {
    return this.canSend(socket) && this.send(socket, encoded) !== 0;
  }

  private send(socket: Socket, frame: string | ArrayBuffer): number {
    try {
      const sent = socket.send(frame);
      if (sent !== 0) return sent;
    } catch {
      // A dropped frame requires the client to reconnect and resync.
    }
    socket.terminate();
    return 0;
  }

  private closeNativeSocket(socket: Socket, code: number, reason: string): void {
    if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
    try {
      socket.close(code, reason);
    } catch {
      // already closing/closed
    }
  }
}
