import { testId } from "../helpers/uuid";
import { serve, type ServerType } from "@hono/node-server";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { reserveFreePort } from "./port";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import WebSocket from "ws";
import { type OidcProviderConfig } from "../../src/server/modules/auth/oidc/config";
import { createNodeRuntime, type NodeRuntime } from "../../src/deploy/targets/node-community/application";
import { createNodeWebSocketUpgradeHandler } from "../../src/deploy/runtimes/node/websocket";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/node/local-disk-object-storage";
import { SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX, SYNC_WEBSOCKET_PROTOCOL, type BlobObjectStorage } from "../../src/server/modules/sync";
import { createApiRequest, createTestApiClient } from "../helpers/api-client";

export const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const TSX_BIN = path.join(API_ROOT, "node_modules/.bin/tsx");

export const SELF_HOST_ALLOWED_EMAIL = "self-host-e2e@test.invalid";

function nodeApiClient(baseUrl: string) {
	return createTestApiClient(createApiRequest(baseUrl, (request) => fetch(request)));
}

export async function signUpAndCreateVault(client: ReturnType<typeof nodeApiClient>) {
	const owner = await client.signUpAccount({
		email: SELF_HOST_ALLOWED_EMAIL,
		password: "correct horse battery staple",
		name: "E2E",
	});
	return client.createVault(owner);
}

export function listPublicFiles(dir: string, prefix = ""): string[] {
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

/** Boots a full self-hosted Node runtime (libSQL app DB + SQLite coordinator + local disk blobs) against an ephemeral port. */
export async function bootServer(
	existingDataDir?: string, oidc?: OidcProviderConfig, storage?: BlobObjectStorage,
) {
	const dataDir = existingDataDir ?? mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-"));
	// Keep the bound port while initializing the runtime with its public URL.
	// A probe that closes first can lose the port to another test worker.
	let runtime: NodeRuntime | undefined;
	const server = serve({
		hostname: "127.0.0.1", port: 0,
		fetch: (request, env) => runtime?.fetch(request, env) ?? new Response(null, { status: 503 }),
	});
	try {
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing self-host test port");
		const baseUrl = `http://127.0.0.1:${address.port}`;
		runtime = await createNodeRuntime({
			dataDir,
			publicUrl: baseUrl,
			betterAuthSecret: "test-secret-test-secret-test-secret",
			authAllowedEmails: `${SELF_HOST_ALLOWED_EMAIL},member@test.invalid`,
			syncTokenSecret: "test-sync-token-secret-test-sync",
			blobStorage: storage ?? new LocalDiskBlobObjectStorage(path.join(dataDir, "blobs")),
			oidc,
		});
		const wss = createNodeWebSocketUpgradeHandler(runtime, baseUrl);
		server.on("upgrade", wss.handleUpgrade);
		return { dataDir, runtime, server, wss, baseUrl, api: nodeApiClient(baseUrl) };
	} catch (error) {
		server.close();
		await runtime?.dispose();
		if (existingDataDir === undefined) rmSync(dataDir, { recursive: true, force: true });
		throw error;
	}
}

export async function closeServer(server: ServerType, wss: ReturnType<typeof createNodeWebSocketUpgradeHandler>) {
	// The upgrade handler also drains disconnect jobs that still use SQLite.
	await Promise.all([
		wss.close(1001, "test shutdown"),
		new Promise<void>(resolve => server.close(() => resolve())),
	]);
}

export async function waitForHealth(baseUrl: string, deadline = Date.now() + 10_000): Promise<void> {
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
export async function bootSubprocessServer(dataDir: string, extraEnv: Record<string, string> = {}) {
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

export function killAndWaitForExit(child: ChildProcess): Promise<void> {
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

export async function uploadBlob(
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

export function connectSocket(baseUrl: string, vaultId: string, token: string): Promise<WebSocket> {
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

export function decodeMessage(data: WebSocket.RawData): Record<string, unknown> {
	const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(new Uint8Array(data));
	return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
}

export function nextMessage(ws: WebSocket, matching?: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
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

export function sendHello(ws: WebSocket, requestId: string) {
	ws.send(JSON.stringify({ type: "hello", requestId, lastKnownCursor: 0, clientType: "cli", clientVersion: "0.1.0" }));
	return nextMessage(ws, (message) => message.type === "hello_ack");
}

export function commitFirstEntry(ws: WebSocket, encryptedMetadata: string) {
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

export function requestEntryStates(ws: WebSocket) {
	ws.send(JSON.stringify({
		type: "list_entry_states",
		requestId: "list-1",
		sinceCursor: 0,
		targetCursor: null,
		after: null,
		limit: 10,
	}));
}

export function listEntryStates(ws: WebSocket) {
	requestEntryStates(ws);
	return nextMessage(ws, (message) => message.type === "entry_states_listed");
}
