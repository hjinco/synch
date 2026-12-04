import type { WebSocket as WsWebSocket } from "ws";

import type {
	ServerControlMessage,
	SocketSession,
} from "../../../server/features/sync-coordinator/application/dto/types";
import { SocketBroadcaster } from "../../../server/features/sync-coordinator/adapters/outbound/socket/socket-broadcaster";
import type { SocketGateway } from "../../../server/features/sync-coordinator/application/ports/outbound";
import { shouldReplaceSocketSession } from "../../../server/features/sync-coordinator/domain/socket-policy";

type SocketRecord = { id: string; session: SocketSession };

/** Node socket adapter; application code sees only opaque connection IDs. */
export class NodeSocketGateway extends SocketBroadcaster<WsWebSocket> implements SocketGateway {
	private readonly sockets = new Map<WsWebSocket, SocketRecord>();

	async openSocket(): Promise<Response> {
		throw new Error(
			"NodeSocketGateway.openSocket is unreachable: the Node runtime upgrades sockets directly.",
		);
	}

	registerSocket(socket: WsWebSocket, session: SocketSession): string {
		const id = crypto.randomUUID();
		this.sockets.set(socket, { id, session });
		this.closeSupersededSockets(socket, session);
		return id;
	}

	socketCount(): number {
		return this.sockets.size;
	}

	connectionIdFor(socket: WsWebSocket): string | null {
		return this.sockets.get(socket)?.id ?? null;
	}

	unregisterSocket(socket: WsWebSocket): void {
		this.sockets.delete(socket);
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
			if (record.id === connectionId && socket.readyState === socket.OPEN) return record.session;
		}
		return null;
	}

	listSocketSessions(): { connectionId: string; session: SocketSession }[] {
		return [...this.sockets].filter(([socket]) => socket.readyState === socket.OPEN)
			.map(([, record]) => ({ connectionId: record.id, session: record.session }));
	}

	sendSocketMessage(connectionId: string, message: ServerControlMessage): boolean {
		const socket = this.socketFor(connectionId);
		return socket ? this.trySend(socket, JSON.stringify(message)) : false;
	}

	protected socketsForBroadcast() {
		return this.sockets.keys();
	}

	protected sessionForBroadcast(socket: WsWebSocket): SocketSession | null {
		return this.sockets.get(socket)?.session ?? null;
	}

	closeSocket(connectionId: string, code: number, reason: string): void {
		const socket = this.socketFor(connectionId);
		if (socket) this.closeNativeSocket(socket, code, reason);
	}

	closeAllSockets(code: number, reason: string): void {
		for (const socket of this.sockets.keys()) this.closeNativeSocket(socket, code, reason);
	}

	private socketFor(connectionId: string): WsWebSocket | null {
		for (const [socket, record] of this.sockets) {
			if (record.id === connectionId) return socket;
		}
		return null;
	}

	private closeSupersededSockets(current: WsWebSocket, session: SocketSession): void {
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

	protected trySend(socket: WsWebSocket, encoded: string): boolean {
		if (socket.readyState !== socket.OPEN) return false;
		try {
			socket.send(encoded);
			return true;
		} catch {
			return false;
		}
	}

	private closeNativeSocket(socket: WsWebSocket, code: number, reason: string): void {
		if (socket.readyState === socket.CLOSING || socket.readyState === socket.CLOSED) return;
		try {
			socket.close(code, reason);
		} catch {
			// already closing/closed
		}
	}
}
