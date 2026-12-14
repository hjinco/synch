import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { CoordinatorSocketService } from "../../../src/deploy/runtimes/cloudflare/durable-object-service";
import { apiRequest, issueSyncToken, signUpAndCreateVault } from "../../helpers/api";
import { testId } from "../../helpers/uuid";

async function openSocket() {
	const { sessionCookie, vaultId } = await signUpAndCreateVault();
	const { token } = await issueSyncToken(sessionCookie, vaultId, testId("version-policy"));
	const response = await apiRequest(`/v1/vaults/${vaultId}/socket`, {
		headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `synch.v1, synch.auth.${token}` },
	});
	expect(response.status).toBe(101);
	const socket = response.webSocket!;
	socket.accept();
	const closed = new Promise<CloseEvent>(resolve => socket.addEventListener("close", event => {
		if (socket.readyState !== WebSocket.CLOSED) socket.close();
		resolve(event);
	}, { once: true }));
	return { socket, vaultId, closed };
}

const hello = { type: "hello", requestId: "hello", lastKnownCursor: 0 };

it.each(["cli", "obsidian-plugin"])("rejects outdated %s before hello_ack", async clientType => {
	const { socket, closed } = await openSocket();
	const messages: unknown[] = [];
	socket.addEventListener("message", event => messages.push(event.data));
	socket.send(JSON.stringify({ ...hello, clientType, clientVersion: "0.0.0" }));
	expect(await closed).toMatchObject({ code: 4406, reason: "update_required" });
	expect(messages).toEqual([]);
});

it("requires hello before accepting sync requests", async () => {
	const { socket, closed } = await openSocket();
	socket.send(JSON.stringify({ type: "list_deleted_entries", requestId: "list", before: null, limit: 1 }));
	expect(await closed).toMatchObject({ code: 1008, reason: "hello required" });
});

it("rechecks an attached client on wake and closes it if the minimum has risen", async () => {
	const { socket, closed, vaultId } = await openSocket();
	const reply = new Promise<MessageEvent>(resolve => socket.addEventListener("message", resolve, { once: true }));
	socket.send(JSON.stringify({ ...hello, clientType: "cli", clientVersion: "99.0.0" }));
	expect(JSON.parse(String((await reply).data))).toMatchObject({ type: "hello_ack" });
	await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_, state) => {
		const [server] = state.getWebSockets();
		const original = server.deserializeAttachment();
		expect(original).toMatchObject({ client: { type: "cli", version: "99.0.0" } });
		new CoordinatorSocketService(state).revalidateSockets();
		expect(server.readyState).toBe(WebSocket.OPEN);
		server.serializeAttachment({ ...original, client: { type: "cli", version: "0.0.0" } });
		new CoordinatorSocketService(state).revalidateSockets();
	});
	expect(await closed).toMatchObject({ code: 4406, reason: "update_required" });
});
