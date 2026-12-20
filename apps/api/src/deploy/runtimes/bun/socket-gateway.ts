import type { ServerWebSocket } from "bun";

import type { ServerControlMessage, SocketGateway } from "../../../server/modules/sync";
import type { SocketSession } from "../../../server/engine";
import { shouldReplaceSocketSession } from "../../../server/engine";
import { SocketBroadcaster } from "../../../server/modules/sync";

type Socket = Pick<ServerWebSocket<unknown>, "readyState" | "send" | "close" | "terminate" | "getBufferedAmount">;
type SocketRecord = {
	id: string;
	session: SocketSession;
	drain?: PromiseWithResolvers<boolean>;
};

/** Bun socket adapter; application code sees only opaque connection IDs. */
export class BunSocketGateway extends SocketBroadcaster<Socket> implements SocketGateway {
	private readonly sockets = new Map<Socket, SocketRecord>();

	async openSocket(): Promise<Response> {
		throw new Error(
			"BunSocketGateway.openSocket is unreachable: the Bun runtime upgrades sockets directly.",
		);
	}

	registerSocket(socket: Socket, session: SocketSession): string {
		const id = crypto.randomUUID();
		this.sockets.set(socket, { id, session });
		this.closeSupersededSockets(socket, session);
		return id;
	}

	socketCount(): number {
		return this.sockets.size;
	}

	connectionIdFor(socket: Socket): string | null {
		return this.sockets.get(socket)?.id ?? null;
	}

	unregisterSocket(socket: Socket): void {
		this.sockets.get(socket)?.drain?.resolve(false);
		this.sockets.delete(socket);
	}

	handleDrain(socket: Socket): void {
		const record = this.sockets.get(socket);
		if (record?.drain && socket.getBufferedAmount() === 0) {
			record.drain.resolve(true);
			record.drain = undefined;
		}
	}

	attachSocketSession(connectionId: string, session: SocketSession): void {
		for (const record of this.sockets.values()) {
			if (record.id === connectionId) {
				record.session = session;
				return;
			}
		}
	}

	readSocketSession(connectionId: string): SocketSession | null {
		for (const [socket, record] of this.sockets) {
			if (record.id === connectionId && socket.readyState === WebSocket.OPEN) return record.session;
		}
		return null;
	}

	listSocketSessions() {
		return [...this.sockets].filter(([socket]) => socket.readyState === WebSocket.OPEN)
			.map(([socket, record]) => ({
				connectionId: record.id,
				session: record.session,
				close: (code: number, reason: string) => this.closeNativeSocket(socket, code, reason),
			}));
	}

	sendSocketMessage(connectionId: string, message: ServerControlMessage): boolean {
		const socket = this.socketFor(connectionId);
		return socket ? this.trySend(socket, JSON.stringify(message)) : false;
	}

	async sendSocketBinary(connectionId: string, frame: ArrayBuffer, signal: AbortSignal) {
		const socket = this.socketFor(connectionId);
		if (!socket || signal.aborted || !this.canSend(socket)) return false;
		const record = this.sockets.get(socket)!;
		const sent = this.send(socket, frame);
		if (sent !== -1) return sent > 0;

		// Bun accepted the frame into the socket buffer. Keep the transfer
		// slot until every queued frame drains, or discard all on abort.
		const drain = record.drain ??= Promise.withResolvers<boolean>();
		const abort = () => {
			drain.resolve(false);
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
		return this.sockets.keys();
	}

	protected sessionForBroadcast(socket: Socket): SocketSession | null {
		return this.sockets.get(socket)?.session ?? null;
	}

	closeSocket(connectionId: string, code: number, reason: string): void {
		const socket = this.socketFor(connectionId);
		if (socket) this.closeNativeSocket(socket, code, reason);
	}

	closeAllSockets(code: number, reason: string): void {
		for (const socket of this.sockets.keys()) this.closeNativeSocket(socket, code, reason);
	}

	private socketFor(connectionId: string): Socket | null {
		for (const [socket, record] of this.sockets) {
			if (record.id === connectionId) return socket;
		}
		return null;
	}

	private closeSupersededSockets(current: Socket, session: SocketSession): void {
		for (const [socket, record] of this.sockets) {
			if (
				socket !== current &&
				shouldReplaceSocketSession(record.session, session)
			) {
				this.sendSocketMessage(record.id, {
					type: "session_error",
					code: "local_vault_replaced",
					message: "connection replaced by a newer sync session for this local vault",
				});
				this.closeSocket(record.id, 4409, "superseded by newer connection");
			}
		}
	}

	private canSend(socket: Socket): boolean {
		if (socket.readyState !== WebSocket.OPEN) return false;
		const session = this.sockets.get(socket)?.session;
		if (!session || !(session.authExpiresAt > Date.now())) {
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
