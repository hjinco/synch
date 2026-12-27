import { onTestFinished } from "bun:test";
import { SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX, SYNC_WEBSOCKET_PROTOCOL } from "../../../src/server/modules/sync";
import type { ClientControlMessage } from "../../../src/server/modules/sync/websocket/requests";
import { apiRequest, expectStatus } from "./api";

type SocketAuth = "protocol" | "bearer";

export function socketRequest(vaultId: string, token: string, auth: SocketAuth = "protocol") {
	const headers = new Headers({ upgrade: "websocket" });
	if (auth === "bearer") {
		headers.set("authorization", `Bearer ${token}`);
	} else {
		headers.set("Sec-WebSocket-Protocol", `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token}`);
	}
	return apiRequest(`/v1/vaults/${vaultId}/socket`, { headers });
}

export async function openSyncSocket(vaultId: string, token: string, auth?: SocketAuth) {
	const response = await expectStatus(socketRequest(vaultId, token, auth), 101);
	const socket = response.webSocket;
	if (!socket) throw new Error("Missing WebSocket on upgrade");
	socket.accept();
	onTestFinished(() => {
		if (socket.readyState === WebSocket.OPEN) socket.close();
	});
	const closed = new Promise<CloseEvent>(resolve => {
		socket.addEventListener("close", event => {
			if (socket.readyState !== WebSocket.CLOSED) socket.close();
			resolve(event);
		}, { once: true });
	});

	const request = async (message: ClientControlMessage): Promise<unknown> => {
		const reply = new Promise<MessageEvent>(resolve => socket.addEventListener("message", resolve, { once: true }));
		socket.send(JSON.stringify(message));
		const event = await Promise.race([reply, closed]);
		if ("code" in event) throw new Error(`Socket closed before ${message.type} reply (${event.code}): ${event.reason}`);
		return JSON.parse(String(event.data));
	};

	return { socket, closed, request };
}
