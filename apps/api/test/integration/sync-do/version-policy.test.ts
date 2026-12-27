import { env } from "cloudflare:workers";
import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { expect, it } from "bun:test";
import metadata from "../../../metadata.json";
import { CoordinatorSocketService } from "../../../src/deploy/runtimes/cloudflare/durable-object-service";
import { openSyncSocket } from "../../helpers/cloudflare/socket";
import { issueSyncToken, signUpAndCreateVault } from "../../helpers/cloudflare/api";

async function openSocket(vault?: Awaited<ReturnType<typeof signUpAndCreateVault>>) {
	const { sessionCookie, vaultId } = vault ?? await signUpAndCreateVault();
	const { token } = await issueSyncToken(sessionCookie, vaultId, crypto.randomUUID());
	return { vaultId, ...await openSyncSocket(vaultId, token) };
}

const hello = { type: "hello", requestId: "hello", lastKnownCursor: 0 } as const;

it("pauses only the legacy connection before closing it, leaving the vault available", async () => {
	const vault = await signUpAndCreateVault();
	const current = await openSocket(vault);
	expect(await current.request({ ...hello, clientType: "obsidian-plugin", clientVersion: "0.8.0" }))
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

	expect(await current.request({ type: "list_deleted_entries", requestId: "list", before: null, limit: 1 }))
		.toMatchObject({ type: "deleted_entries_listed", requestId: "list" });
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
	{ clientType: "obsidian-plugin", clientVersion: "0.7.99" },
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
] as const)("accepts the minimum %s version and requires identity on every hello", async (clientType, clientVersion) => {
	const { socket, closed, request } = await openSocket();
	expect(await request({ ...hello, clientType, clientVersion })).toMatchObject({ type: "hello_ack" });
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
	const { closed, request, vaultId } = await openSocket();
	expect(await request({ ...hello, clientType: "cli", clientVersion: "99.0.0" }))
		.toMatchObject({ type: "hello_ack" });
	await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (_, state) => {
		const [server] = state.getWebSockets();
		const original = server.deserializeAttachment();
		expect(original).toMatchObject({ client: { type: "cli", version: "99.0.0" } });
		const service = new CoordinatorSocketService(state);
		service.revalidateSockets();
		expect(server.readyState).toBe(WebSocket.OPEN);
		server.serializeAttachment({ ...original, client });
		service.revalidateSockets();
	});
	expect(await closed).toMatchObject({ code: 4406, reason: "update_required" });
});
