import type { ServerControlMessage, SocketGateway } from "../../../server/modules/sync";
import type { SocketSession } from "../../../server/engine";
import { shouldReplaceSocketSession } from "../../../server/engine";
import { SocketBroadcaster } from "../../../server/modules/sync";
import { selectSyncWebSocketProtocol } from "../../../server/modules/sync";

type SocketAttachment = SocketSession & { connectionId: string };

/** Durable Object socket adapter. Application code addresses sockets by opaque IDs. */
export class CoordinatorSocketService extends SocketBroadcaster<WebSocket> implements SocketGateway {
	private readonly connectionIds = new WeakMap<WebSocket, string>();

	constructor(private readonly ctx: DurableObjectState) {
		super();
	}

	async openSocket(request: Request, socketSession: SocketSession, onOpen: () => Promise<void>): Promise<Response> {
		const selectedProtocol = selectSyncWebSocketProtocol(request);
		const socketPair = new WebSocketPair();
		const client = socketPair[0];
		const server = socketPair[1];
		this.acceptWebSocket(server);
		const connectionId = this.connectionIdFor(server);
		this.attachSocketSession(connectionId, socketSession);
		this.closeSupersededSockets(server, socketSession);
		try {
			await onOpen();
		} catch (error) {
			this.closeNativeSocket(server, 1012, "could not schedule session maintenance");
			throw error;
		}
		return new Response(null, {
			status: 101,
			headers: selectedProtocol ? { "Sec-WebSocket-Protocol": selectedProtocol } : undefined,
			webSocket: client,
		});
	}

	connectionIdFor(socket: WebSocket): string {
		const existing = this.connectionIds.get(socket);
		if (existing) return existing;
		const attachment = readSerializedAttachment(socket);
		if (
			attachment &&
			typeof attachment === "object" &&
			"connectionId" in attachment &&
			typeof attachment.connectionId === "string"
		) {
			this.connectionIds.set(socket, attachment.connectionId);
			return attachment.connectionId;
		}
		const connectionId = crypto.randomUUID();
		this.connectionIds.set(socket, connectionId);
		return connectionId;
	}

	acceptWebSocket(socket: WebSocket): void {
		this.ctx.acceptWebSocket(socket);
	}

	attachSocketSession(connectionId: string, session: SocketSession): void {
		const socket = this.findSocket(connectionId);
		if (!socket) return;
		socket.serializeAttachment({ ...session, connectionId } satisfies SocketAttachment);
	}

	sendSocketMessage(connectionId: string, message: ServerControlMessage): boolean {
		const socket = this.findSocket(connectionId);
		return socket ? this.trySend(socket, JSON.stringify(message)) : false;
	}

	protected socketsForBroadcast() {
		return this.ctx.getWebSockets();
	}

	protected sessionForBroadcast(socket: WebSocket): SocketSession | null {
		return this.readOpenSession(socket, this.connectionIdFor(socket));
	}

	closeSocket(connectionId: string, code: number, reason: string): void {
		const socket = this.findSocket(connectionId);
		if (socket) this.closeNativeSocket(socket, code, reason);
	}

	closeAllSockets(code: number, reason: string): void {
		for (const socket of this.ctx.getWebSockets()) this.closeNativeSocket(socket, code, reason);
	}

	closeSupersededSockets(current: WebSocket, session: SocketSession): void {
		const currentConnectionId = this.connectionIdFor(current);
		for (const socket of this.ctx.getWebSockets()) {
			const connectionId = this.connectionIdFor(socket);
			if (socket === current || connectionId === currentConnectionId) continue;
			const existing = this.readSocketSessionFromSocket(socket, connectionId);
			if (existing && shouldReplaceSocketSession(existing, session)) {
				this.sendSocketMessage(connectionId, {
					type: "session_error",
					code: "local_vault_replaced",
					message: "connection replaced by a newer sync session for this local vault",
				});
				this.closeSocket(connectionId, 4409, "superseded by newer connection");
			}
		}
	}

	readSocketSession(connectionId: string): SocketSession | null {
		const socket = this.findSocket(connectionId);
		return socket ? this.readOpenSession(socket, connectionId) : null;
	}

	private readOpenSession(socket: WebSocket, connectionId: string): SocketSession | null {
		if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return null;
		return this.readSocketSessionFromSocket(socket, connectionId);
	}

	listSocketSessions() {
		return this.ctx.getWebSockets().flatMap((socket) => {
			const connectionId = this.connectionIdFor(socket);
			const session = this.readOpenSession(socket, connectionId);
			return session ? [{
				connectionId,
				session,
				close: (code: number, reason: string) => this.closeNativeSocket(socket, code, reason),
			}] : [];
		});
	}

	private readSocketSessionFromSocket(
		socket: WebSocket,
		connectionId: string,
	): SocketSession | null {
		const attachment = readSerializedAttachment(socket);
		if (!attachment || typeof attachment !== "object") return null;
		const maybeSession = attachment as Partial<SocketAttachment>;
		if (
			(maybeSession.connectionId !== undefined && maybeSession.connectionId !== connectionId) ||
			typeof maybeSession.sid !== "string" || !maybeSession.sid ||
			typeof maybeSession.authExpiresAt !== "number" || !Number.isSafeInteger(maybeSession.authExpiresAt) ||
			typeof maybeSession.userId !== "string" ||
			typeof maybeSession.localVaultId !== "string" ||
			typeof maybeSession.vaultId !== "string"
		) return null;
		if (
			maybeSession.accessVersion !== undefined &&
			(!Number.isSafeInteger(maybeSession.accessVersion) || maybeSession.accessVersion < 1)
		) return null;
		return {
			userId: maybeSession.userId,
			sid: maybeSession.sid,
			authExpiresAt: maybeSession.authExpiresAt,
			localVaultId: maybeSession.localVaultId,
			vaultId: maybeSession.vaultId,
			...(maybeSession.accessVersion === undefined ? {} : { accessVersion: maybeSession.accessVersion }),
			displayName: typeof maybeSession.displayName === "string" ? maybeSession.displayName : "",
			wantsStorageStatus: maybeSession.wantsStorageStatus === true,
			wantsPresence: maybeSession.wantsPresence === true,
			presenceEntryId:
				typeof maybeSession.presenceEntryId === "string"
					? maybeSession.presenceEntryId
					: null,
			presenceWatchEntryIds: Array.isArray(maybeSession.presenceWatchEntryIds)
				? maybeSession.presenceWatchEntryIds.filter(
						(entryId): entryId is string =>
							typeof entryId === "string" && entryId.trim().length > 0,
					)
				: [],
		};
	}

	private findSocket(connectionId: string): WebSocket | null {
		for (const socket of this.ctx.getWebSockets()) {
			if (this.connectionIdFor(socket) === connectionId) return socket;
		}
		return null;
	}

	protected trySend(socket: WebSocket, encoded: string): boolean {
		if (socket.readyState !== WebSocket.OPEN) return false;
		if (!this.checkSocketAuth(socket)) return false;
		try {
			socket.send(encoded);
			return true;
		} catch (error) {
			if (isClosedWebSocketSendError(error)) return false;
			throw error;
		}
	}

	// A hibernating socket may predate session-bound credentials.
	closeExpiredSockets(): void {
		for (const socket of this.ctx.getWebSockets()) this.checkSocketAuth(socket);
	}

	private checkSocketAuth(socket: WebSocket): boolean {
		const session = this.readSocketSessionFromSocket(socket, this.connectionIdFor(socket));
		if (session && session.authExpiresAt > Date.now()) return true;
		this.closeNativeSocket(socket, 1012, "refresh sync credentials");
		return false;
	}

	private closeNativeSocket(socket: WebSocket, code: number, reason: string): void {
		if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
		try {
			socket.close(code, reason);
		} catch (error) {
			if (!isClosedWebSocketCloseError(error)) throw error;
		}
	}
}

function readSerializedAttachment(socket: WebSocket): unknown {
	return socket.deserializeAttachment() as unknown;
}

function isClosedWebSocketSendError(error: unknown): boolean {
	return error instanceof TypeError && /after close|closed|closing/i.test(error.message);
}

function isClosedWebSocketCloseError(error: unknown): boolean {
	return error instanceof TypeError && /already.*closed|closed|closing/i.test(error.message);
}
