import { decodeId } from "../../src/server/db/do/uuid";
import { testId } from "../helpers/uuid";
import { createPasswordWrappedRemoteVaultKey, unwrapRemoteVaultKeyWithPassword } from "../../../../packages/vault-crypto/src/crypto";
import { SharingClient, SharingManager, type StoredKeyReceiver } from "../../../../packages/sync-client/src/remote";
import type { HttpClient } from "../../../../packages/sync-client/src/http";
import { serve, type ServerType } from "@hono/node-server";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import Database from "better-sqlite3";

import { parseOidcProviderConfig, type OidcProviderConfig } from "../../src/server/modules/auth/oidc/config";
import { OIDC_RETRY_COOLDOWN_MS } from "../../src/server/modules/auth/oidc/auth";
import { createNodeRuntime } from "../../src/deploy/targets/node-community/application";
import { createNodeWebSocketUpgradeHandler } from "../../src/deploy/runtimes/node/websocket";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/node/local-disk-object-storage";
import {
	CoordinatorClient,
	SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
	SYNC_WEBSOCKET_PROTOCOL,
} from "../../src/server/modules/sync";
import { createApiRequest, createTestApiClient, uniqueId } from "../helpers/api-client";
import { createFakeIdp } from "../helpers/fake-idp";
import { startFakeIdpServer } from "./fake-idp-server";

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TSX_BIN = path.join(API_ROOT, "node_modules/.bin/tsx");

const SELF_HOST_ALLOWED_EMAIL = "self-host-e2e@test.invalid";

function nodeApiClient(baseUrl: string) {
	return createTestApiClient(createApiRequest(baseUrl, (request) => fetch(request)));
}

async function signUpAndCreateVault(client: ReturnType<typeof nodeApiClient>) {
	const owner = await client.signUpAccount({
		email: SELF_HOST_ALLOWED_EMAIL,
		password: "correct horse battery staple",
		name: "E2E",
	});
	return client.createVault(owner);
}

function listPublicFiles(dir: string, prefix = ""): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			files.push(...listPublicFiles(path.join(dir, entry.name), relative));
		} else if (entry.isFile()) {
			files.push(relative);
		}
	}
	return files.sort();
}

/** Reserves a free TCP port synchronously so `publicUrl` (needed for better-auth's trusted-origin check) can be correct *before* the real server binds - `port: 0` only tells you the port after listening starts. */
async function reserveFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() => {
				if (!address || typeof address === "string") {
					reject(new Error("failed to reserve a free port"));
					return;
				}
				resolve(address.port);
			});
		});
	});
}

class SlowDeleteDisk extends LocalDiskBlobObjectStorage {
	readonly started = Promise.withResolvers<void>();
	readonly resume = Promise.withResolvers<void>();
	readonly batches: string[][] = [];

	override async deleteMany(keys: readonly string[]) {
		this.batches.push([...keys]);
		this.started.resolve();
		await this.resume.promise;
		return super.deleteMany(keys);
	}
}

/** Boots a full self-hosted Node runtime (libSQL app DB + SQLite coordinator + local disk blobs) against an ephemeral port. */
async function bootServer(
	existingDataDir?: string, oidc?: OidcProviderConfig, storage?: LocalDiskBlobObjectStorage,
) {
	const dataDir = existingDataDir ?? mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-"));
	const port = await reserveFreePort();
	const baseUrl = `http://127.0.0.1:${port}`;
	const runtime = await createNodeRuntime({
		dataDir,
		publicUrl: baseUrl,
		betterAuthSecret: "test-secret-test-secret-test-secret",
		authAllowedEmails: `${SELF_HOST_ALLOWED_EMAIL},member@test.invalid`,
		syncTokenSecret: "test-sync-token-secret-test-sync",
		blobStorage: storage ?? new LocalDiskBlobObjectStorage(path.join(dataDir, "blobs")),
		oidc,
	});
	const { wss, handleUpgrade } = createNodeWebSocketUpgradeHandler(runtime, baseUrl);
	const server = serve({ fetch: (request) => runtime.fetch(request), port });
	server.on("upgrade", handleUpgrade);
	await new Promise<void>((resolve) => server.once("listening", resolve));
	return { dataDir, runtime, server, wss, baseUrl, api: nodeApiClient(baseUrl) };
}

function closeServer(server: ServerType, wss: import("ws").WebSocketServer): Promise<void> {
	return new Promise((resolve) => {
		wss.close();
		server.close(() => resolve());
	});
}

async function waitForHealth(baseUrl: string, deadline = Date.now() + 10_000): Promise<void> {
	for (;;) {
		try {
			const response = await fetch(`${baseUrl}/health`);
			if (response.ok) {
				return;
			}
		} catch {
			// server not accepting connections yet
		}
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${baseUrl}/health`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/**
 * Spawns the real CLI entrypoint (`deploy/targets/node-community/main.ts`, via `tsx`) as an actual OS
 * process, so it can be killed with SIGKILL. An in-process `runtime.dispose()`
 * always closes SQLite cleanly (checkpointing the WAL); a SIGKILL leaves an
 * uncheckpointed `-wal` file behind, which is the actual crash-recovery path
 * `locking_mode = EXCLUSIVE` + WAL replay needs to be exercised against.
 */
async function bootSubprocessServer(dataDir: string, extraEnv: Record<string, string> = {}) {
	const port = await reserveFreePort();
	const baseUrl = `http://127.0.0.1:${port}`;
	// `detached: true` makes this child the leader of its own process group.
	// `tsx`'s CLI itself spawns a grandchild node process (rather than
	// exec-ing in place) to run the actual app, so SIGKILL-ing just the
	// direct child pid leaves that grandchild running - and still holding
	// the vault's exclusive SQLite lock forever. Killing the whole group
	// (via a negative pid, see `killAndWaitForExit`) reaches it too.
	const child = spawn(TSX_BIN, ["src/deploy/targets/node-community/main.ts"], {
		cwd: API_ROOT,
			env: {
			...process.env,
			DATA_DIR: dataDir,
			PORT: String(port),
			PUBLIC_URL: baseUrl,
			BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
			AUTH_ALLOWED_EMAILS: SELF_HOST_ALLOWED_EMAIL,
			SYNC_TOKEN_SECRET: "test-sync-token-secret-test-sync",
			...extraEnv,
		},
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const exited = new Promise<never>((_resolve, reject) => {
		child.once("exit", (code, signal) => {
			reject(new Error(`self-host process exited early (code=${code}, signal=${signal}): ${stderr}`));
		});
	});
	await Promise.race([waitForHealth(baseUrl), exited]);
	child.removeAllListeners("exit");
	return { baseUrl, child, api: nodeApiClient(baseUrl) };
}

function killAndWaitForExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		child.once("exit", () => resolve());
		// Negative pid targets the whole process group (see the `detached: true`
		// comment in `bootSubprocessServer` for why a plain `child.kill()` isn't
		// enough to reach tsx's grandchild node process).
		if (typeof child.pid === "number") {
			try {
				process.kill(-child.pid, "SIGKILL");
				return;
			} catch {
				// group already gone; fall through to killing the direct child
			}
		}
		child.kill("SIGKILL");
	});
}

const OIDC_CLIENT_SECRET = "test-oidc-client-secret";

function setCookieHeader(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((pair) => pair.split(";")[0] ?? "")
		.filter(Boolean)
		.join("; ");
}

async function startOidcSignIn(baseUrl: string): Promise<{ url: URL; cookie: string }> {
	const response = await fetch(`${baseUrl}/v1/auth/sign-in/social`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: baseUrl },
		body: JSON.stringify({
			provider: "oidc",
			callbackURL: `${baseUrl}/dashboard`,
			errorCallbackURL: `${baseUrl}/sign-in-error`,
		}),
	});
	const body = (await response.json()) as { url?: string };
	if (!body.url) {
		throw new Error(
			`sign-in/social did not return an authorization url (status ${response.status})`,
		);
	}
	return { url: new URL(body.url), cookie: setCookieHeader(response) };
}

async function uploadBlob(
	baseUrl: string,
	token: string,
	vaultId: string,
	blobId: string,
	body: string,
): Promise<void> {
	const payload = new TextEncoder().encode(body);
	const response = await fetch(
		`${baseUrl}/v1/vaults/${vaultId}/blobs/${blobId}`,
		{
			method: "PUT",
			headers: {
				authorization: `Bearer ${token}`,
				"x-blob-size": String(payload.byteLength),
			},
			body: payload,
		},
	);
	expect(response.status).toBe(201);
}

function connectSocket(baseUrl: string, vaultId: string, token: string): Promise<WebSocket> {
	const wsUrl = `${baseUrl.replace("http://", "ws://")}/v1/vaults/${vaultId}/socket`;
	const ws = new WebSocket(wsUrl, [
		SYNC_WEBSOCKET_PROTOCOL,
		`${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token}`,
	]);
	return new Promise((resolve, reject) => {
		ws.once("open", () => resolve(ws));
		ws.once("error", reject);
	});
}

function decodeMessage(data: WebSocket.RawData): Record<string, unknown> {
	const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(new Uint8Array(data));
	return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
}

function nextMessage(ws: WebSocket, matching?: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error("timed out waiting for message")), 5000);
		const onMessage = (data: WebSocket.RawData) => {
			const parsed = decodeMessage(data);
			if (matching && !matching(parsed)) {
				return;
			}
			clearTimeout(timeout);
			ws.off("message", onMessage);
			resolve(parsed);
		};
		ws.on("message", onMessage);
	});
}

function sendHello(ws: WebSocket, requestId: string) {
	ws.send(JSON.stringify({ type: "hello", requestId, lastKnownCursor: 0 }));
	return nextMessage(ws, (message) => message.type === "hello_ack");
}

function commitFirstEntry(ws: WebSocket, encryptedMetadata: string) {
	ws.send(JSON.stringify({
		type: "commit_mutations",
		requestId: "commit-1",
		mutations: [{
			mutationId: testId("mutation-1"),
			entryId: testId("entry-1"),
			op: "upsert",
			baseRevision: 0,
			blobId: testId("blob-1"),
			encryptedMetadata,
		}],
	}));
	return nextMessage(ws, (message) => message.type === "commit_mutations_committed");
}

function requestEntryStates(ws: WebSocket) {
	ws.send(JSON.stringify({
		type: "list_entry_states",
		requestId: "list-1",
		sinceCursor: 0,
		targetCursor: null,
		after: null,
		limit: 10,
	}));
}

function listEntryStates(ws: WebSocket) {
	requestEntryStates(ws);
	return nextMessage(ws, (message) => message.type === "entry_states_listed");
}

describe("self-hosted Node runtime: end-to-end sync", () => {
	let cleanup: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		for (const fn of cleanup.reverse()) {
			await fn();
		}
		cleanup = [];
	});

	it("rejects a coordinator file restored under a different vault ID", async () => {
		const { dataDir, runtime, server, wss } = await bootServer();
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));

		const namespace = runtime.coordinatorNamespace;
		await namespace.getOrCreateRuntime(testId("restored")).ready;
		await namespace.closeAll();
		const db = new Database(path.join(dataDir, "vaults", testId("restored") + ".sqlite"));
		try {
			db.prepare(`INSERT INTO coordinator_state (id, vault_id, storage_limit_bytes, max_file_size_bytes)
				VALUES (1, unhex(?, '-'), 0, 0)`).run(testId("original"));
		} finally {
			db.close();
		}

		await expect(namespace.getOrCreateRuntime(testId("restored")).ready).rejects.toThrow(/vault id mismatch/i);
	});

	it("applies configured history retention to existing vaults after process restarts", async () => {
		const dataDir = mkdtempSync(path.join(tmpdir(), "synch-retention-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		let owner: Awaited<ReturnType<typeof signUpAndCreateVault>> | undefined;
		const previousExpiries = new Map<string, number>();
		// Exercise the real env parser and entrypoint, including returning to the default.
		for (const days of [1, 90, 30, 1]) {
			const phase = previousExpiries.size;
			const running = await bootSubprocessServer(dataDir, days === 1 ? {} : {
				VERSION_HISTORY_RETENTION_DAYS: String(days),
			});
			cleanup.push(() => killAndWaitForExit(running.child));
			owner ??= await signUpAndCreateVault(running.api);
			const { token } = await running.api.issueSyncToken(owner.sessionCookie, owner.vaultId, testId("retention-device"));
			const ws = await connectSocket(running.baseUrl, owner.vaultId, token);
			cleanup.push(() => ws.terminate());
			await sendHello(ws, "hello");
			for (let revision = 0; revision < 2; revision++) {
				const blobId = testId(`blob-${phase}-${revision}`);
				await uploadBlob(running.baseUrl, token, owner.vaultId, blobId, "encrypted content");
				ws.send(JSON.stringify({
					type: "commit_mutations", requestId: `commit-${phase}-${revision}`,
					mutations: [{ mutationId: testId(`m-${phase}-${revision}`), entryId: testId(`entry-${phase}`),
						op: "upsert", baseRevision: revision, blobId, encryptedMetadata: `encrypted-${revision}` }],
				}));
				await nextMessage(ws, message => message.type === "commit_mutations_committed");
			}
			ws.terminate();
			await killAndWaitForExit(running.child);
			const db = new Database(path.join(dataDir, "vaults", `${owner.vaultId}.sqlite`));
			try {
				expect(db.prepare("SELECT version_history_retention_days AS days FROM coordinator_state").get()).toEqual({ days });
				const rows = db.prepare("SELECT hex(version_id) AS version_id, entry_id, captured_at, expires_at FROM entry_versions").all() as {
					version_id: string; entry_id: Buffer; captured_at: number; expires_at: number;
				}[];
				const fresh = rows.filter(row => decodeId(row.entry_id) === testId(`entry-${phase}`));
				expect(fresh.length).toBeGreaterThan(0);
				for (const row of fresh) expect(row.expires_at - row.captured_at).toBe(days * 86_400_000);
				for (const [id, expiry] of previousExpiries) {
					expect(rows.find(row => row.version_id === id)?.expires_at).toBe(expiry);
				}
				for (const row of fresh) previousExpiries.set(row.version_id, row.expires_at);
			} finally {
				db.close();
			}
		}
	}, 30_000);

    it("shares retained history through personal passwords, recovers with approval, and closes revoked sockets", async () => {
      const { baseUrl, dataDir, runtime, server, wss, api } = await bootServer();
      cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
      cleanup.push(() => runtime.dispose());
      cleanup.push(() => closeServer(server, wss));
      const owner = await signUpAndCreateVault(api);
      const { sessionCookie: memberCookie, userId } = await api.signUpAccount({
        email: "member@test.invalid", password: "another correct horse battery", name: "Member",
      });
      const request = async (cookie: string, path: string, method = "GET", body?: unknown) => {
        const response = await fetch(`${baseUrl}${path}`, { method, headers: { cookie, origin: baseUrl, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { response, json: await response.json() as Record<string, any> };
      };
      const ownerIdentity = await request(owner.sessionCookie, "/v1/auth/get-session");
      const organizationId = (await request(owner.sessionCookie, "/v1/organizations")).json.organizations[0].id as string;
      const wrapped = await createPasswordWrappedRemoteVaultKey("owner keeps a private passphrase");
      const created = await request(owner.sessionCookie, "/v1/vaults", "POST", { name: "Shared history", organizationId, initialWrapper: { kind: "password", envelope: wrapped.envelope } });
      expect(created.response.status).toBe(201);
      const vaultId = created.json.vault.id as string;
      const { token: ownerToken } = await api.issueSyncToken(owner.sessionCookie, vaultId, testId("owner-device"));
      const ownerSocket = await connectSocket(baseUrl, vaultId, ownerToken); cleanup.push(() => ownerSocket.terminate());
      await sendHello(ownerSocket, "hello-owner");
      for (let revision = 0; revision < 2; revision++) {
        await uploadBlob(baseUrl, ownerToken, vaultId, testId(`history-${revision}`), `encrypted historical content ${revision}`);
        ownerSocket.send(JSON.stringify({ type: "commit_mutations", requestId: `commit-${revision}`, mutations: [{ mutationId: testId(`mutation-${revision}`), entryId: testId("shared-file"), op: "upsert", baseRevision: revision, blobId: testId(`history-${revision}`), encryptedMetadata: `metadata-${revision}` }] }));
        await nextMessage(ownerSocket, message => message.type === "commit_mutations_committed");
      }
      const invite = await request(owner.sessionCookie, `/v1/organizations/${organizationId}/invitations`, "POST", { email: "member@test.invalid", role: "member" });
      expect(invite.response.status).toBe(201);
      expect((await request(memberCookie, `/v1/invitations/${invite.json.id}/accept`, "POST")).response.status).toBe(200);
      expect((await request(memberCookie, `/v1/vaults/${vaultId}/bootstrap`)).response.status).toBe(403);
      expect((await request(memberCookie, `/v1/vaults/${owner.vaultId}/bootstrap`)).response.status).toBe(403);
      let loseCompleteResponse = true;
      const http = (cookie: string): HttpClient => ({ request: async input => {
        const headers = new Headers(input.headers); headers.delete("authorization"); headers.set("cookie", cookie); headers.set("origin", baseUrl);
        const response = await fetch(input.url, { method: input.method, headers, body: input.body });
        const json = await response.json();
        if (cookie === memberCookie && input.url.endsWith("/complete") && loseCompleteResponse && response.ok) { loseCompleteResponse = false; throw new Error("response lost"); }
        return { status: response.status, json };
      } });
      const secrets = new Map<string, StoredKeyReceiver>();
      const secretStore = { read: async (scope: string) => secrets.get(scope) ?? null, write: async (scope: string, value: StoredKeyReceiver | null) => { if (value) secrets.set(scope, value); else secrets.delete(scope); } };
      const memberClient = new SharingClient(http(memberCookie), baseUrl, "cookie-auth");
      let receiver = new SharingManager(memberClient, userId, secretStore);
      const sender = new SharingManager(new SharingClient(http(owner.sessionCookie), baseUrl, "cookie-auth"), ownerIdentity.json.user.id, secretStore);
      const pending = await receiver.begin(vaultId);
      await expect(sender.approve(pending, wrapped.remoteVaultKey, "wrong-code")).rejects.toThrow("verification code");
      await sender.approve(pending, wrapped.remoteVaultKey, await receiver.verificationCode(pending));
      const password = "member has a separate passphrase";
      await expect(receiver.receive(vaultId, password, password)).rejects.toThrow("response lost");
      // Recreate the manager to model a device restart after an ambiguous response.
      receiver = new SharingManager(memberClient, userId, secretStore);
      await receiver.receive(vaultId, password, password);
      expect(secrets.size).toBe(0);
      const bootstrap = (await request(memberCookie, `/v1/vaults/${vaultId}/bootstrap`)).json;
      expect(bootstrap.wrappers).toHaveLength(1); expect(bootstrap.wrappers[0].userId).toBe(userId);
      expect(await unwrapRemoteVaultKeyWithPassword(password, bootstrap.wrappers[0].envelope, { vaultId, userId })).toEqual(wrapped.remoteVaultKey);
      const recovery = await receiver.begin(vaultId); expect(recovery.purpose).toBe("recovery");
      await sender.approve(recovery, wrapped.remoteVaultKey, await receiver.verificationCode(recovery));
      const recoveredPassword = "a freshly recovered personal phrase";
      await receiver.receive(vaultId, recoveredPassword, recoveredPassword);
      await receiver.changePassword(vaultId, wrapped.remoteVaultKey, "another personally chosen phrase", "another personally chosen phrase");
      const ownerBootstrap = (await request(owner.sessionCookie, `/v1/vaults/${vaultId}/bootstrap`)).json;
      expect(ownerBootstrap.wrappers[0].envelope).toEqual(wrapped.envelope);
      const { token } = await api.issueSyncToken(memberCookie, vaultId, testId("member-device"));
      const memberSocket = await connectSocket(baseUrl, vaultId, token); cleanup.push(() => memberSocket.terminate());
      await sendHello(memberSocket, "hello-member");
      memberSocket.send(JSON.stringify({ type: "list_entry_versions", requestId: "history", entryId: testId("shared-file"), before: null, limit: 10 }));
      const history = await nextMessage(memberSocket, message => message.type === "entry_versions_listed");
      expect(history).toMatchObject({ versions: expect.arrayContaining([expect.objectContaining({ blobId: testId("history-1") })]) });
      const closed = new Promise<number>(resolve => memberSocket.once("close", code => resolve(code)));
      expect((await request(owner.sessionCookie, `/v1/organizations/${organizationId}/members/${userId}`, "DELETE")).response.status).toBe(200);
      expect(await closed).toBe(1012);
      const deniedBlob = await fetch(`${baseUrl}/v1/vaults/${vaultId}/blobs/${testId("history-1")}`, { headers: { authorization: `Bearer ${token}` } });
      expect(deniedBlob.status).toBe(403);
      expect((await request(memberCookie, "/v1/sync/token", "POST", { vaultId, localVaultId: testId("member-device") })).response.status).toBe(403);
      expect((await request(memberCookie, `/v1/invitations/${invite.json.id}/accept`, "POST")).response.status).toBe(200);
      expect((await request(memberCookie, `/v1/vaults/${vaultId}/bootstrap`)).response.status).toBe(403);
      for (const page of ["organizations", "invitations"]) expect((await fetch(`${baseUrl}/${page}`)).status).toBe(200);
    }, 20000);

	it("cleans orphaned upload parts before serving after a process crash", async () => {
		const dataDir = mkdtempSync(path.join(tmpdir(), "synch-orphan-upload-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const first = await bootSubprocessServer(dataDir);
		cleanup.push(() => killAndWaitForExit(first.child));
		const blobDir = path.join(dataDir, "blobs");
		mkdirSync(path.join(blobDir, "vault"), { recursive: true });
		writeFileSync(path.join(blobDir, "vault", "complete"), "good");
		writeFileSync(path.join(blobDir, ".uploads", "interrupted.part"), "partial");
		await killAndWaitForExit(first.child);
		const second = await bootSubprocessServer(dataDir);
		cleanup.push(() => killAndWaitForExit(second.child));
		expect(readdirSync(path.join(blobDir, ".uploads")).filter(name => name.endsWith(".part"))).toEqual([]);
		expect(readFileSync(path.join(blobDir, "vault", "complete"), "utf8")).toBe("good");
	});

	it.each(["timeout", "disconnect"] as const)("survives five concurrent upload failures (%s), then retries after restart", async (mode) => {
		const dataDir = mkdtempSync(path.join(tmpdir(), "synch-interrupted-upload-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const first = await bootSubprocessServer(dataDir, { REQUEST_TIMEOUT_MS: "2000", SYNC_TOKEN_TTL_SECONDS: "2" });
		cleanup.push(() => killAndWaitForExit(first.child));
		const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
		const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
		const device = await connectSocket(first.baseUrl, vaultId, token);
		cleanup.push(() => device.close());
		await sendHello(device, "hello");
		// Internal compensation and administrator repair stay private in self-hosting.
		expect((await fetch(`${first.baseUrl}/internal/v1/vaults/${vaultId}/blobs/interrupted-0/stage`, { method: "DELETE" })).status).toBe(404);
		expect((await fetch(`${first.baseUrl}/admin/v1/vaults/${vaultId}/sync-repair`, { method: "POST" })).status).toBe(404);
		const sizes = [6, 10, 11, 11, 16].map((mb) => mb * 1024 * 1024);
		const responses = await Promise.all(sizes.map((size, i) => new Promise<number | null>((resolve, reject) => {
			const req = httpRequest(`${first.baseUrl}/v1/vaults/${vaultId}/blobs/${testId("interrupted-" + i)}`, {
				method: "PUT", headers: { authorization: `Bearer ${token}`, "content-length": size, "x-blob-size": size },
			}, (res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode!));
			});
			const timer = setInterval(() => req.write(Buffer.alloc(1024)), 50);
			const disconnectTimer = mode === "disconnect" ? setTimeout(() => req.destroy(), 200) : undefined;
			req.on("error", (error: NodeJS.ErrnoException) => {
				if (mode === "disconnect") resolve(null);
				else if (error.code !== "ECONNRESET") reject(error);
			});
			req.on("close", () => { clearInterval(timer); clearTimeout(disconnectTimer); });
		})));
		expect(responses).toEqual(sizes.map(() => mode === "timeout" ? 408 : null));
		await waitForHealth(first.baseUrl);
		expect(first.child.exitCode).toBeNull();
		// The failed attempts must remove incomplete files before restart.
		await expect.poll(() => listPublicFiles(path.join(dataDir, "blobs"))).toEqual([]);
		await expect.poll(() => readdirSync(path.join(dataDir, "blobs", ".uploads"))).toEqual([]);
		// Failed uploads retain their quota reservation until staged-blob GC.
		const { token: observerToken } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("observer"));
		const observer = await connectSocket(first.baseUrl, vaultId, observerToken);
		cleanup.push(() => observer.close());
		expect(await sendHello(observer, "observer-hello"))
			.toMatchObject({ storageStatus: { storageUsedBytes: sizes.reduce((sum, size) => sum + size, 0) } });
		await killAndWaitForExit(first.child);
		const second = await bootSubprocessServer(dataDir);
		cleanup.push(() => killAndWaitForExit(second.child));
		const { token: retryToken } = await second.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
		// Retry the same blob IDs with complete bodies, in parallel, at a bounded rate.
		await Promise.all(sizes.map(async (size, i) => {
			const payload = Buffer.alloc(size, i + 1);
			const url = `${second.baseUrl}/v1/vaults/${vaultId}/blobs/${testId("interrupted-" + i)}`;
			await new Promise<void>((resolve, reject) => {
				const req = httpRequest(url, { method: "PUT", headers: { authorization: `Bearer ${retryToken}`, "x-blob-size": size, "content-length": size } }, res => {
					res.resume();
					res.on("end", () => res.statusCode === 201 ? resolve() : reject(new Error(`upload status ${res.statusCode}`)));
				});
				let offset = 0;
				const timer = setInterval(() => {
					if (req.writableNeedDrain) return;
					const end = Math.min(offset + 256 * 1024, size);
					req.write(payload.subarray(offset, end));
					offset = end;
					if (offset === size) { clearInterval(timer); req.end(); }
				}, 10);
				req.on("error", reject);
				req.on("close", () => clearInterval(timer));
			});
			const downloaded = await fetch(url, { headers: { authorization: `Bearer ${retryToken}` } });
			expect(downloaded.status).toBe(200);
			expect(Buffer.from(await downloaded.arrayBuffer()).equals(payload)).toBe(true);
		}));
	}, 40_000);

	it("serves the built assets, server-rendered auth pages and known SPA routes", async () => {
		const { dataDir, runtime, server, wss, baseUrl } = await bootServer();
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));

		const publicFiles = listPublicFiles(path.join(API_ROOT, "public"));
		expect(publicFiles).toEqual(expect.arrayContaining(["favicon.ico"]));

		for (const file of publicFiles) {
			const urlPath = `/${file}`;
			const response = await fetch(`${baseUrl}${urlPath}`);
			expect(response.status, urlPath).toBe(200);
			const contentType = response.headers.get("content-type") ?? "";
			if (file.endsWith(".html")) {
				expect(contentType, urlPath).toMatch(/^text\/html/);
			} else if (file.endsWith(".css")) {
				expect(contentType, urlPath).toMatch(/css/);
			} else if (file.endsWith(".js")) {
				expect(contentType, urlPath).toMatch(/javascript/);
			} else if (file.endsWith(".json")) {
				expect(contentType, urlPath).toMatch(/^application\/json/);
			} else if (file.endsWith(".txt")) {
				expect(contentType, urlPath).toMatch(/^text\/plain/);
			}
		}

		for (const page of ["/device", "/signin", "/signup", "/vaults", "/organizations", "/o/team/vaults", "/o/team/vaults/", "/invitations"]) {
			const response = await fetch(`${baseUrl}${page}`);
			expect(response.status, page).toBe(200);
			expect(response.headers.get("content-type"), page).toMatch(/^text\/html/);
		}

		const trailingSlash = await fetch(`${baseUrl}/device/`);
		expect(trailingSlash.status).toBe(200);
		expect(trailingSlash.headers.get("content-type")).toMatch(/^text\/html/);

		const root = await fetch(`${baseUrl}/`);
		expect(root.status).toBe(404);
		await expect(root.json()).resolves.toMatchObject({ error: "not_found" });

		const missing = await fetch(`${baseUrl}/definitely-not-a-public-asset`);
		expect(missing.status).toBe(404);
		await expect(missing.json()).resolves.toMatchObject({ error: "not_found" });
	});

	it("renews the existing Node socket and continues handling requests", async () => {
		const { dataDir, runtime, server, wss, baseUrl, api } = await bootServer();
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));
		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const device = testId("renewal-device");
		const initial = await api.issueSyncToken(sessionCookie, vaultId, device);
		const first = await connectSocket(baseUrl, vaultId, initial.token);
		cleanup.push(() => first.terminate());
		const hello = await sendHello(first, "opening");
		expect(hello.reauthenticateAfterMs).toBeGreaterThan(0);
		const fresh = await api.issueSyncToken(sessionCookie, vaultId, device);
		const renewed = nextMessage(first);
		first.send(JSON.stringify({ type: "reauthenticate", requestId: "renew", token: fresh.token }));
		expect(await renewed).toMatchObject({
			type: "reauthenticated", requestId: "renew", reauthenticateAfterMs: expect.any(Number),
		});
		const ack = nextMessage(first);
		first.send(JSON.stringify({ type: "heartbeat", requestId: "still-connected" }));
		expect(await ack).toMatchObject({ type: "heartbeat_ack" });
	});

	it("rejects a WebSocket reconnect to a paused vault with 503", async () => {
		const { dataDir, runtime, server, wss, baseUrl, api } = await bootServer();
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));

		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("pause-device"));
		const socket = await connectSocket(baseUrl, vaultId, token);
		cleanup.push(() => socket.terminate());
		const closed = new Promise<number>((resolve) => socket.once("close", resolve));
		const coordinator = runtime.coordinatorNamespace.getByName(vaultId);
		const paused = await coordinator.fetch(new Request(`http://internal/internal/v1/vaults/${vaultId}/sync-pause`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "test" }),
		}));
		expect(paused.status).toBe(200);
		expect(await closed).toBe(1013);
		await expect(connectSocket(baseUrl, vaultId, token)).rejects.toThrow("Unexpected server response: 503");
	});

	it("syncs a mutation between two simulated devices with no Cloudflare dependency", async () => {
		const { dataDir, runtime, server, wss, baseUrl, api } = await bootServer();
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));

		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token: tokenA } = await api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
		const { token: tokenB } = await api.issueSyncToken(sessionCookie, vaultId, testId("device-b"));

		const deviceA = await connectSocket(baseUrl, vaultId, tokenA);
		const deviceB = await connectSocket(baseUrl, vaultId, tokenB);
		cleanup.push(() => deviceA.close());
		cleanup.push(() => deviceB.close());

		// "hello" is what provisions the vault's coordinator state
		// (VaultLifecycleService.ensureVaultState) on first contact - staging a
		// blob before any device has said hello has nothing to stage against.
		await sendHello(deviceA, "hello-a");
		await sendHello(deviceB, "hello-b");

		await uploadBlob(baseUrl, tokenA, vaultId, testId("blob-1"), "encrypted file contents");

		const deviceBBroadcast = nextMessage(deviceB, (m) => m.type === "cursor_advanced");

		const committed = await commitFirstEntry(deviceA, "ciphertext-from-device-a");
		expect(committed).toMatchObject({
			results: [{ status: "accepted", entryId: testId("entry-1"), revision: 1 }],
		});

		await deviceBBroadcast;

		const listed = await listEntryStates(deviceB);
		expect(listed).toMatchObject({
			entries: [
				{
					entryId: testId("entry-1"),
					revision: 1,
					encryptedMetadata: "ciphertext-from-device-a",
				},
			],
		});
	});

	it("acknowledges a purge without waiting for disk and lets only an existing download finish", async () => {
		const dataDir = mkdtempSync(path.join(tmpdir(), "synch-purge-"));
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const deletes: string[] = [];
		class SlowDownload extends LocalDiskBlobObjectStorage {
			private firstRead = true;

			override async download(key: string) {
				if (this.firstRead) {
					this.firstRead = false;
					started.resolve();
					await resume.promise;
				}
				return super.download(key);
			}
			override async deleteMany(keys: readonly string[]) {
				deletes.push(...keys);
				return super.deleteMany(keys);
			}
		}
		const disk = new SlowDownload(path.join(dataDir, "blobs"));
		const { runtime, server, wss, baseUrl, api } = await bootServer(dataDir, undefined, disk);
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));
		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token: a } = await api.issueSyncToken(sessionCookie, vaultId, testId("a"));
		const { token: b } = await api.issueSyncToken(sessionCookie, vaultId, testId("b"));
		const first = await connectSocket(baseUrl, vaultId, a);
		const second = await connectSocket(baseUrl, vaultId, b);
		cleanup.push(() => first.terminate(), () => second.terminate(), () => resume.resolve());
		await sendHello(first, "a");
		await sendHello(second, "b");
		const ids = [testId("reading"), testId("unused")];
		for (const id of ids) await uploadBlob(baseUrl, a, vaultId, id, "body");
		for (const op of ["upsert", "delete"]) {
			first.send(JSON.stringify({
				type: "commit_mutations", requestId: op,
				mutations: ids.map(id => ({
					entryId: id, op, mutationId: testId(op + id), baseRevision: op === "upsert" ? 0 : 1,
					blobId: op === "upsert" ? id : null, encryptedMetadata: "meta",
				})),
			}));
			expect(await nextMessage(first, m => m.requestId === op))
				.toMatchObject({ results: ids.map(() => ({ status: "accepted" })) });
		}
		const download = (id: string) => fetch(`${baseUrl}/v1/vaults/${vaultId}/blobs/${id}`, {
			headers: { authorization: `Bearer ${b}` },
		});
		const active = download(testId("reading"));
		await started.promise;
		first.send(JSON.stringify({
			type: "purge_deleted_entries", requestId: "purge", entries: ids.map(entryId => ({ entryId, revision: 2 })),
		}));
		expect(await nextMessage(first, m => m.requestId === "purge"))
			.toMatchObject({ results: ids.map(() => ({ status: "accepted" })) });
		await listEntryStates(second);
		expect(deletes).toEqual([]);
		for (const id of ids) {
			expect(await disk.exists(`${vaultId}/${id}`)).toBe(true);
			expect((await download(id)).status).toBe(404);
		}
		second.send(JSON.stringify({
			type: "commit_mutations", requestId: "reuse",
			mutations: [{ entryId: testId("copy"), op: "upsert", mutationId: testId("copy"), baseRevision: 0,
				blobId: testId("reading"), encryptedMetadata: "meta" }],
		}));
		expect(await nextMessage(second, m => m.requestId === "reuse"))
			.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
		resume.resolve();
		expect(await (await active).text()).toBe("body");
	});

	async function startQuotaCleanup() {
		const dataDir = mkdtempSync(path.join(tmpdir(), "synch-pressure-"));
		const disk = new SlowDeleteDisk(path.join(dataDir, "blobs"));
		const { runtime, server, wss, baseUrl, api } = await bootServer(dataDir, undefined, disk);
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));
		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("pressure"));
		const ws = await connectSocket(baseUrl, vaultId, token);
		cleanup.push(() => ws.terminate(), () => disk.resume.resolve());
		await sendHello(ws, "hello");
		const coordinator = new CoordinatorClient(runtime.coordinatorNamespace);
		const policy = await coordinator.applyVaultPolicy(vaultId, {
			syncedVaults: 1, storageLimitBytes: 4, maxFileSizeBytes: 0, versionHistoryRetentionDays: 1,
		});
		expect(await policy.json()).toMatchObject({ applied: true });
		await uploadBlob(baseUrl, token, vaultId, testId("blob-1"), "body");
		await commitFirstEntry(ws, "before");
		ws.send(JSON.stringify({
			type: "commit_mutations", requestId: "del",
			mutations: [{ mutationId: testId("delete"), entryId: testId("entry-1"), baseRevision: 1, op: "delete", blobId: null, encryptedMetadata: "deleted" }],
		}));
		expect(await nextMessage(ws, m => m.requestId === "del")).toMatchObject({ results: [{ status: "accepted" }] });
		ws.send(JSON.stringify({
			type: "purge_deleted_entries", requestId: "purge", entries: [{ entryId: testId("entry-1"), revision: 2 }],
		}));
		expect(await nextMessage(ws, m => m.requestId === "purge")).toMatchObject({ results: [{ status: "accepted" }] });

		const upload = fetch(`${baseUrl}/v1/vaults/${vaultId}/blobs/${testId("replacement")}`, {
			method: "PUT", headers: { authorization: `Bearer ${token}`, "x-blob-size": "4" }, body: "next",
		});
		await disk.started.promise;
		return { upload, ws, coordinator, vaultId, disk };
	}

	it("holds new sync requests during quota cleanup while heartbeats keep the same socket alive", async () => {
		const { upload, ws, vaultId, disk } = await startQuotaCleanup();
		const replies: string[] = [];
		const list = listEntryStates(ws).then(() => replies.push("list"));
		ws.send(JSON.stringify({ type: "heartbeat", requestId: "ping" }));
		const heartbeat = await nextMessage(ws, m => m.requestId === "ping");
		expect(heartbeat.type).toBe("heartbeat_ack");
		expect(replies).toEqual([]);
		expect(await disk.exists(`${vaultId}/${testId("blob-1")}`)).toBe(true);
		disk.resume.resolve();
		const [response] = await Promise.all([upload, list]);
		expect(response.status).toBe(201);
		expect(replies).toEqual(["list"]);
		expect(await disk.exists(`${vaultId}/${testId("blob-1")}`)).toBe(false);
		expect(await disk.exists(`${vaultId}/${testId("replacement")}`)).toBe(true);
	}, 15_000);

	it("applies access changes while a WebSocket query is waiting for quota cleanup", async () => {
		const { upload, ws, coordinator, vaultId, disk } = await startQuotaCleanup();
		const closed = new Promise<number>(resolve => ws.once("close", code => resolve(code)));
		const replies: Record<string, unknown>[] = [];
		ws.on("message", data => replies.push(decodeMessage(data)));
		requestEntryStates(ws);
		// The heartbeat confirms the earlier message reached the server.
		ws.send(JSON.stringify({ type: "heartbeat", requestId: "ping" }));
		await nextMessage(ws, m => m.requestId === "ping");
		await coordinator.refreshSharingAccess(vaultId);
		expect((await coordinator.setSyncPause(vaultId, "maintenance")).status).toBe(200);
		expect(await closed).toBe(1013);
		disk.resume.resolve();
		expect((await upload).status).toBe(503);
		expect(replies).not.toContainEqual(expect.objectContaining({ type: "entry_states_listed" }));
	});

	it("restarts a pending GC job without blocking an unrelated WebSocket commit on disk deletion", async () => {
		const first = await bootServer();
		cleanup.push(() => rmSync(first.dataDir, { recursive: true, force: true }));
		const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
		const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
		const original = await connectSocket(first.baseUrl, vaultId, token);
		await sendHello(original, "hello");
		await uploadBlob(first.baseUrl, token, vaultId, testId("abandoned"), "old");
		await uploadBlob(first.baseUrl, token, vaultId, testId("blob-1"), "good");
		original.terminate();
		await closeServer(first.server, first.wss);
		await first.runtime.dispose();

		const db = new Database(path.join(first.dataDir, "vaults", vaultId + ".sqlite"));
		try {
			db.prepare("UPDATE blobs SET delete_after=1 WHERE blob_id=unhex(?, '-')").run(testId("abandoned"));
			db.exec("UPDATE maintenance_jobs SET due_at=1 WHERE key='blob_gc'");
		} finally { db.close(); }

		const disk = new SlowDeleteDisk(path.join(first.dataDir, "blobs"));
		const second = await bootServer(first.dataDir, undefined, disk);
		cleanup.push(() => second.runtime.dispose());
		cleanup.push(() => closeServer(second.server, second.wss));
		try {
			await second.runtime.coordinatorNamespace.getOrCreateRuntime(vaultId).ready;
			await disk.started.promise;
			const socket = await connectSocket(second.baseUrl, vaultId, token);
			cleanup.push(() => socket.terminate());
			await sendHello(socket, "hello");
			socket.send(JSON.stringify({
				type: "commit_mutations", requestId: "late",
				mutations: [{ entryId: testId("old"), mutationId: testId("late"), op: "upsert", baseRevision: 0,
					blobId: testId("abandoned"), encryptedMetadata: "late" }],
			}));
			expect(await nextMessage(socket, m => m.requestId === "late")).toMatchObject({
				results: [{ status: "rejected", code: "blob_not_found" }],
			});
			expect(await commitFirstEntry(socket, "new")).toMatchObject({ results: [{ status: "accepted" }] });
			expect(disk.batches).toEqual([[`${vaultId}/${testId("abandoned")}`]]);
		} finally {
			disk.resume.resolve();
		}
	}, 15_000);

	it("survives a clean process restart without losing committed data", async () => {
		const first = await bootServer();

		const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
		const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
		const device = await connectSocket(first.baseUrl, vaultId, token);

		await sendHello(device, "hello");
		await uploadBlob(first.baseUrl, token, vaultId, testId("blob-1"), "encrypted file contents");
		await commitFirstEntry(device, "ciphertext-before-crash");

		// This is a *clean* shutdown (dispose() checkpoints and closes SQLite
		// properly) - it verifies that data persists across a normal restart.
		// It deliberately does NOT cover a mid-write SIGKILL, where the WAL
		// file is left uncheckpointed and `locking_mode=EXCLUSIVE` must let a
		// fresh process recover it - see the SIGKILL test below for that.
		device.terminate();
		await closeServer(first.server, first.wss);
		await first.runtime.dispose();

		// "Restart": open a brand new runtime against the same data directory,
		// as a fresh process would. The session cookie from before the crash
		// still works, since it's stored in the (also persisted) app DB.
		const second = await bootServer(first.dataDir);
		cleanup.push(() => rmSync(first.dataDir, { recursive: true, force: true }));
		cleanup.push(() => second.runtime.dispose());
		cleanup.push(() => closeServer(second.server, second.wss));

		const { token: token2 } = await second.api.issueSyncToken(sessionCookie, vaultId, testId("device-b"));
		const device2 = await connectSocket(second.baseUrl, vaultId, token2);
		cleanup.push(() => device2.close());
		await sendHello(device2, "hello");
		const listed = await listEntryStates(device2);
		expect(listed).toMatchObject({
			entries: [{ entryId: testId("entry-1"), revision: 1, encryptedMetadata: "ciphertext-before-crash" }],
		});
	});

	it(
		"survives a SIGKILL mid-session without corrupting the SQLite backend",
		async () => {
			const dataDir = mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-sigkill-"));
			cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));

			const first = await bootSubprocessServer(dataDir);
			cleanup.push(() => killAndWaitForExit(first.child));

			const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
			const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
			const device = await connectSocket(first.baseUrl, vaultId, token);
			await sendHello(device, "hello");
			await uploadBlob(first.baseUrl, token, vaultId, testId("blob-1"), "encrypted file contents");
			await commitFirstEntry(device, "ciphertext-before-sigkill");

			// No graceful shutdown at all: the OS tears the process down mid-flight,
			// leaving whatever the SQLite WAL/lock state happened to be at that
			// instant. `locking_mode = EXCLUSIVE` must release its OS-level lock
			// when the process dies (the OS does this automatically on exit), and
			// a fresh process must be able to open the file and replay the WAL.
			device.terminate();
			await killAndWaitForExit(first.child);

			const second = await bootSubprocessServer(dataDir);
			cleanup.push(() => killAndWaitForExit(second.child));

			const { token: token2 } = await second.api.issueSyncToken(sessionCookie, vaultId, testId("device-b"));
			const device2 = await connectSocket(second.baseUrl, vaultId, token2);
			cleanup.push(() => device2.close());
			await sendHello(device2, "hello");
			const listed = await listEntryStates(device2);
			expect(listed).toMatchObject({
				entries: [{ entryId: testId("entry-1"), revision: 1, encryptedMetadata: "ciphertext-before-sigkill" }],
			});
		},
		30_000,
	);

	it("completes an OIDC sign-in against the self-hosted Node runtime using a real fake-IdP HTTP server", async () => {
		// Unlike the Workers-pool version of this test (test/integration/auth/oidc.test.ts),
		// nothing here patches globalThis.fetch: the fake IdP is a real,
		// locally-listening node:http server, and the Node runtime's own
		// outbound calls to its token and JWKS endpoints go over a real socket -
		// proving the OIDC round trip on the one runtime the Workers integration
		// suite never exercises.
		const idpPort = await reserveFreePort();
		const idp = await createFakeIdp(`http://127.0.0.1:${idpPort}`);
		const idpServer = await startFakeIdpServer(idp);
		cleanup.push(() => idpServer.close());

		const oidc = parseOidcProviderConfig({
			discoveryUrl: idp.discoveryUrl,
			clientId: idp.clientId,
			clientSecret: OIDC_CLIENT_SECRET,
		});
		if (!oidc) {
			throw new Error("expected a fully-configured OIDC provider for this test");
		}

		const { dataDir, runtime, server, wss, baseUrl } = await bootServer(undefined, oidc);
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));

		const assertedEmail = `${uniqueId("oidc-node-e2e")}@idp.example`;
		const authorize = await startOidcSignIn(baseUrl);
		const nonce = authorize.url.searchParams.get("nonce") ?? "";
		idp.tokenHandler = async () => ({
			status: 200,
			body: idp.tokenResponse(
				await idp.signIdToken({ nonce, sub: uniqueId("oidc-node-sub"), email: assertedEmail }),
			),
		});

		const state = authorize.url.searchParams.get("state") ?? "";
		const callback = await fetch(
			`${baseUrl}/v1/auth/callback/oidc?code=fake-authorization-code&state=${encodeURIComponent(state)}`,
			{
				redirect: "manual",
				headers: { cookie: authorize.cookie, origin: baseUrl },
			},
		);
		expect(callback.status).toBe(302);

		const session = await fetch(`${baseUrl}/v1/auth/get-session`, {
			headers: { cookie: setCookieHeader(callback), origin: baseUrl },
		});
		expect(session.status).toBe(200);
		const sessionJson = (await session.json()) as { user?: { email?: string } } | null;
		// Same assertion as the Workers-pool session test: the email IS the
		// identity contract, and this is what proves the round trip actually
		// created a session rather than merely returning a 302.
		expect(sessionJson?.user?.email).toBe(assertedEmail);
	});

	it("isolates password sign-in from an unreachable OIDC provider and recovers OIDC once it comes back, with no process restart", async () => {
		// Reserving a port without starting an IdP models a startup race.
		// Discovery starts only when the first OIDC request arrives.
		const idpPort = await reserveFreePort();
		const idp = await createFakeIdp(`http://127.0.0.1:${idpPort}`);

		const oidc = parseOidcProviderConfig({
			discoveryUrl: idp.discoveryUrl,
			clientId: idp.clientId,
			clientSecret: OIDC_CLIENT_SECRET,
		});
		if (!oidc) {
			throw new Error("expected a fully-configured OIDC provider for this test");
		}

		const { dataDir, runtime, server, wss, baseUrl } = await bootServer(undefined, oidc);
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		cleanup.push(() => runtime.dispose());
		cleanup.push(() => closeServer(server, wss));

		const signUpBody = JSON.stringify({
			email: SELF_HOST_ALLOWED_EMAIL,
			password: "correct horse battery staple",
			name: "Isolation",
		});

		// Password sign-up has nothing to do with OIDC. An unrelated
		// provider's discovery failure must not take it down too -- this
		// request must finish without starting OIDC discovery at all.
		const signUpWhileUnreachable = await fetch(`${baseUrl}/v1/auth/sign-up/email`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: baseUrl },
			body: signUpBody,
		});
		expect(signUpWhileUnreachable.status, await signUpWhileUnreachable.text()).toBeLessThan(300);

		// Provider configuration stays advertised so browser users can retry.
		const providersWhileUnreachable = await fetch(`${baseUrl}/signin`);
		await expect(providersWhileUnreachable.text()).resolves.toContain(">Continue with Single sign-on<");

		const oidcSignInWhileUnreachable = await fetch(`${baseUrl}/v1/auth/sign-in/social`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: baseUrl },
			body: JSON.stringify({ provider: "oidc", callbackURL: `${baseUrl}/dashboard` }),
		});
		expect(oidcSignInWhileUnreachable.status).toBe(503);

		// Bring the provider up: same process, same runtime, no restart.
		const idpServer = await startFakeIdpServer(idp);
		cleanup.push(() => idpServer.close());

		// The rebuild cooldown means a request landing immediately after the
		// provider comes back can still be served the stale "unavailable"
		// state -- recovery is bounded by the cooldown window, not instant.
		// Waiting it out here is what makes the assertions below about actual
		// recovery, rather than about how quickly it happens.
		await new Promise((resolve) => setTimeout(resolve, OIDC_RETRY_COOLDOWN_MS + 250));

		// Once the cooldown has elapsed, the next request must retry discovery
		// instead of replaying a permanently cached failure -- a full
		// authorize/callback/get-session round trip, same as the "completes an
		// OIDC sign-in" case above, proves OIDC sign-in itself works again, not
		// just that some flag flipped.
		const assertedEmail = `${uniqueId("oidc-recovery")}@idp.example`;
		const authorize = await startOidcSignIn(baseUrl);
		const nonce = authorize.url.searchParams.get("nonce") ?? "";
		idp.tokenHandler = async () => ({
			status: 200,
			body: idp.tokenResponse(
				await idp.signIdToken({ nonce, sub: uniqueId("oidc-recovery-sub"), email: assertedEmail }),
			),
		});

		const state = authorize.url.searchParams.get("state") ?? "";
		const callback = await fetch(
			`${baseUrl}/v1/auth/callback/oidc?code=fake-authorization-code&state=${encodeURIComponent(state)}`,
			{
				redirect: "manual",
				headers: { cookie: authorize.cookie, origin: baseUrl },
			},
		);
		expect(callback.status).toBe(302);

		const session = await fetch(`${baseUrl}/v1/auth/get-session`, {
			headers: { cookie: setCookieHeader(callback), origin: baseUrl },
		});
		expect(session.status).toBe(200);
		const sessionJson = (await session.json()) as { user?: { email?: string } } | null;
		expect(sessionJson?.user?.email).toBe(assertedEmail);

		// The recovery is now also visible in what the sign-in page would show.
		const providersAfterRecovery = await fetch(`${baseUrl}/signin`);
		await expect(providersAfterRecovery.text()).resolves.toContain(">Continue with Single sign-on<");
	});

	it("exits non-zero at boot when the OIDC config is partial", async () => {
		const dataDir = mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-oidc-partial-"));
		cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
		const port = await reserveFreePort();
		const baseUrl = `http://127.0.0.1:${port}`;

		const env = { ...process.env };
		delete env.OIDC_DISCOVERY_URL;
		delete env.OIDC_CLIENT_ID;
		delete env.OIDC_CLIENT_SECRET;

		const child = spawn(TSX_BIN, ["src/deploy/targets/node-community/main.ts"], {
			cwd: API_ROOT,
			env: {
				...env,
				DATA_DIR: dataDir,
				PORT: String(port),
				PUBLIC_URL: baseUrl,
				BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
				AUTH_ALLOWED_EMAILS: SELF_HOST_ALLOWED_EMAIL,
				SYNC_TOKEN_SECRET: "test-sync-token-secret-test-sync",
				// Exactly one of the three OIDC_* variables that gate
				// parseOidcProviderConfig - the other two below are the ones the
				// boot failure must name.
				OIDC_CLIENT_ID: "partial-oidc-client-id",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		cleanup.push(
			() =>
				new Promise<void>((resolve) => {
					if (child.exitCode !== null || child.signalCode !== null) {
						resolve();
						return;
					}
					child.once("exit", () => resolve());
					child.kill("SIGKILL");
				}),
		);

		const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
			(resolve, reject) => {
				const timeout = setTimeout(
					() => reject(new Error(`self-host process did not exit within 10s (stderr: ${stderr})`)),
					10_000,
				);
				child.once("exit", (code, signal) => {
					clearTimeout(timeout);
					resolve({ code, signal });
				});
			},
		);

		// The Node runtime is the one place fail-loudly is achievable at boot -
		// unlike Cloudflare, which has no boot step and only surfaces this as a
		// request-time error. `MissingOidcVariablesError`'s message names every
		// missing variable, and that is what console.error prints to stderr here.
		expect(exit.code).not.toBe(0);
		expect(stderr).toContain("OIDC_DISCOVERY_URL");
		expect(stderr).toContain("OIDC_CLIENT_SECRET");
	});
});
