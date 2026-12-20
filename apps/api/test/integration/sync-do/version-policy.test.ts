import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import metadata from "../../../metadata.json";
import { requiresClientUpdate } from "../../../src/server/modules/plugin-version";
import { CoordinatorSocketService } from "../../../src/deploy/runtimes/cloudflare/durable-object-service";
import { apiRequest, issueSyncToken, signUpAndCreateVault } from "../../helpers/api";

async function openSocket(vault?: Awaited<ReturnType<typeof signUpAndCreateVault>>) {
	const { sessionCookie, vaultId } = vault ?? await signUpAndCreateVault();
	const { token } = await issueSyncToken(sessionCookie, vaultId, crypto.randomUUID());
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

async function request(socket: WebSocket, message: object) {
	const reply = new Promise<MessageEvent>(resolve => socket.addEventListener("message", resolve, { once: true }));
	socket.send(JSON.stringify(message));
	return JSON.parse(String((await reply).data));
}

const allowLegacy = !requiresClientUpdate({ type: "obsidian-plugin", version: "0.7.0" });

it.runIf(allowLegacy)("allows the 0.5.5–0.7.0 hello and subsequent sync requests across revalidation", async () => {
	const { socket, vaultId } = await openSocket();
	expect(await request(socket, hello)).toMatchObject({ type: "hello_ack", requestId: "hello" });
	await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_, state) => {
		new CoordinatorSocketService(state).revalidateSockets();
	});
	expect(await request(socket, { type: "list_deleted_entries", requestId: "list", before: null, limit: 1 }))
		.toMatchObject({ type: "deleted_entries_listed", requestId: "list" });
	socket.close();
});

it.skipIf(allowLegacy)("pauses only the legacy connection before closing it, leaving the vault available", async () => {
	const vault = await signUpAndCreateVault();
	const current = await openSocket(vault);
	expect(await request(current.socket, { ...hello, clientType: "obsidian-plugin", clientVersion: "0.8.0" }))
		.toMatchObject({ type: "hello_ack" });

	const legacy = await openSocket(vault);
	const messages: unknown[] = [];
	legacy.socket.addEventListener("message", event => {
		messages.push(JSON.parse(String(event.data)));
	});
	legacy.socket.send(JSON.stringify({ ...hello, lastKnownCursor: 5 }));
	expect(await legacy.closed).toMatchObject({ code: 4406, reason: "update_required" });
	expect(messages).toEqual([{
		type: "session_error", code: "sync_paused", message: "Please update Synch to continue syncing.",
	}]);

	expect(await request(current.socket, { type: "list_deleted_entries", requestId: "list", before: null, limit: 1 }))
		.toMatchObject({ type: "deleted_entries_listed", requestId: "list" });
	current.socket.close();
});

it.each([
	{ unexpected: true },
	{ requestId: "" },
	{ lastKnownCursor: -1 },
	{ clientType: null, clientVersion: null },
	{ clientType: "obsidian-plugin" },
	{ clientVersion: "0.8.0" },
	{ clientType: "unknown", clientVersion: "0.8.0" },
	{ clientType: "cli", clientVersion: "0.1" },
	{ clientType: "obsidian-plugin", clientVersion: "0.5.4" },
	{ clientType: "cli", clientVersion: "0.0.99" },
])("rejects an unsupported or unidentified client before hello_ack: %j", async fields => {
	const { socket, closed } = await openSocket();
	const messages: unknown[] = [];
	socket.addEventListener("message", event => { messages.push(event.data); });
	socket.send(JSON.stringify({ ...hello, ...fields }));
	expect(await closed).toMatchObject({ code: 4406, reason: "update_required" });
	expect(messages).toEqual([]);
});

it.each([
	["cli", "0.1.0"],
	["obsidian-plugin", metadata.minClientVersion["obsidian-plugin"]],
])("accepts the minimum %s version and requires identity on every hello", async (clientType, clientVersion) => {
	const { socket, closed } = await openSocket();
	expect(await request(socket, { ...hello, clientType, clientVersion })).toMatchObject({ type: "hello_ack" });
	const messages: unknown[] = [];
	socket.addEventListener("message", event => { messages.push(event.data); });
	socket.send(JSON.stringify(hello));
	expect(await closed).toMatchObject({ code: 4406, reason: "update_required" });
	expect(messages).toEqual([]);
});

it("requires hello before accepting sync requests", async () => {
	const { socket, closed } = await openSocket();
	socket.send(JSON.stringify({ type: "list_deleted_entries", requestId: "list", before: null, limit: 1 }));
	expect(await closed).toMatchObject({ code: 1008, reason: "hello required" });
});

it.each([
	undefined,
	{ type: "cli", version: "0.0.0" },
	{ type: "obsidian-plugin", version: "invalid" },
])("rechecks the attached client on wake: %j", async client => {
	const { socket, closed, vaultId } = await openSocket();
	expect(await request(socket, { ...hello, clientType: "cli", clientVersion: "99.0.0" }))
		.toMatchObject({ type: "hello_ack" });
	await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_, state) => {
		const [server] = state.getWebSockets();
		const original = server.deserializeAttachment();
		expect(original).toMatchObject({ client: { type: "cli", version: "99.0.0" } });
		new CoordinatorSocketService(state).revalidateSockets();
		expect(server.readyState).toBe(WebSocket.OPEN);
		server.serializeAttachment({ ...original, client });
		new CoordinatorSocketService(state).revalidateSockets();
	});
	expect(await closed).toMatchObject({ code: 4406, reason: "update_required" });
});
