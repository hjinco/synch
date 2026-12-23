import { expect } from "vitest";
import { envelope } from "../helpers/metadata-envelope";
import { transferClient } from "../helpers/v3-client";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { reserveFreePort } from "./port";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { type OidcProviderConfig } from "../../src/server/modules/auth/oidc/config";
import {
  createBunRuntime,
  type BunRuntime,
} from "../../src/deploy/targets/bun-community/application";
import { serveBun } from "../../src/deploy/runtimes/bun/server";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/bun/local-disk-object-storage";
import type { BlobObjectRepository } from "../../src/server/engine";
import {
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
  SYNC_WEBSOCKET_PROTOCOL,
} from "../../src/server/modules/sync";
import { createApiRequest, createTestApiClient } from "../helpers/api-client";

export const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export function spawnServer(env: Record<string, string>) {
  const childEnv: NodeJS.Dict<string> = { PATH: process.env.PATH, HOST: "127.0.0.1", ...env };
  return spawn("bun", ["--no-env-file", "src/deploy/targets/bun-community/main.ts"], {
    cwd: API_ROOT,
    // Wrangler augments ProcessEnv with required Worker bindings. Pass only the test values.
    env: childEnv as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export const SELF_HOST_ALLOWED_EMAIL = "self-host-e2e@test.invalid";

function bunApiClient(baseUrl: string) {
  return createTestApiClient(createApiRequest(baseUrl, (request) => fetch(request)));
}

export async function signUpAndCreateVault(client: ReturnType<typeof bunApiClient>) {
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

/** Boots a full self-hosted Bun runtime (libSQL app DB + SQLite coordinator + local disk blobs) against an ephemeral port. */
export async function bootServer(
  existingDataDir?: string,
  oidc?: OidcProviderConfig,
  storage?: BlobObjectRepository,
) {
  const dataDir = existingDataDir ?? mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-"));
  // Keep the bound port while initializing the runtime with its public URL.
  // A probe that closes first can lose the port to another test worker.
  let runtime: BunRuntime | undefined;
  const server = serveBun({
    hostname: "127.0.0.1",
    port: 0,
    requestTimeoutMs: 300_000,
    runtime: () => runtime,
  });
  try {
    const baseUrl = server.url.origin;
    runtime = await createBunRuntime({
      dataDir,
      publicUrl: baseUrl,
      betterAuthSecret: "test-secret-test-secret-test-secret",
      authAllowedEmails: `${SELF_HOST_ALLOWED_EMAIL},member@test.invalid`,
      syncTokenSecret: "test-sync-token-secret-test-sync",
      blobStorage: storage ?? new LocalDiskBlobObjectStorage(path.join(dataDir, "blobs")),
      oidc,
    });
    return { dataDir, runtime, server, baseUrl, api: bunApiClient(baseUrl) };
  } catch (error) {
    await server.terminate();
    await runtime?.dispose();
    if (existingDataDir === undefined) rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}

export async function waitForHealth(
  baseUrl: string,
  deadline = Date.now() + 10_000,
): Promise<void> {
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

/** Kill the actual Bun server to exercise uncheckpointed WAL recovery. */
export async function bootSubprocessServer(dataDir: string, extraEnv: Record<string, string> = {}) {
  const port = await reserveFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawnServer({
    DATA_DIR: dataDir,
    PORT: String(port),
    PUBLIC_URL: baseUrl,
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    AUTH_ALLOWED_EMAILS: SELF_HOST_ALLOWED_EMAIL,
    SYNC_TOKEN_SECRET: "test-sync-token-secret-test-sync",
    ...extraEnv,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("exit", (code, signal) => {
      reject(
        new Error(`self-host process exited early (code=${code}, signal=${signal}): ${stderr}`),
      );
    });
  });
  try {
    await Promise.race([waitForHealth(baseUrl), exited]);
  } catch (error) {
    await killAndWaitForExit(child);
    throw error;
  }
  child.removeAllListeners("exit");
  return { baseUrl, child, api: bunApiClient(baseUrl) };
}

export function killAndWaitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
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

export function nextMessage(
  ws: WebSocket,
  matching?: (msg: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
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
  ws.send(
    JSON.stringify({
      type: "hello",
      requestId,
      lastKnownCursor: 0,
      clientType: "cli",
      clientVersion: "0.1.0",
    }),
  );
  return nextMessage(ws, (message) => message.type === "hello_ack");
}

export async function uploadBlock(
  baseUrl: string,
  token: string,
  {
    entryId,
    mutationId,
    baseRevision,
    metadata = "sealed",
    body = "ciphertext-padded-to-valid-v3-block",
    blobId = crypto.randomUUID(),
    transferId = crypto.randomUUID(),
  }: {
    entryId: string;
    mutationId: string;
    baseRevision: number;
    metadata?: string;
    body?: string;
    blobId?: string;
    transferId?: string;
  },
) {
  const raw = new TextEncoder().encode(body);
  const bytes = raw.byteLength >= 32 ? raw : new TextEncoder().encode(body.padEnd(32, "."));
  const client = transferClient((path, init) => fetch(`${baseUrl}${path}`, init), token);
  const response = await client.begin({
    root: { kind: "block", blobId, sizeBytes: bytes.byteLength, bytes },
    transferId,
    mutationId,
    entryId,
    baseRevision,
  });
  expect(response.status).toBe(200);
  return {
    mutationId,
    entryId,
    transferId,
    baseRevision,
    op: "upsert" as const,
    contentRef: { rootKind: "block" as const, rootId: blobId },
    encryptedMetadata: envelope(metadata),
  };
}

export function commitFirstEntry(ws: WebSocket, mutation: Awaited<ReturnType<typeof uploadBlock>>) {
  ws.send(
    JSON.stringify({
      type: "commit_mutations",
      requestId: "commit-1",
      mutations: [mutation],
    }),
  );
  return nextMessage(ws, (message) => message.type === "commit_mutations_committed");
}

export function requestEntryStates(ws: WebSocket) {
  ws.send(
    JSON.stringify({
      type: "list_entry_states",
      requestId: "list-1",
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 10,
    }),
  );
}

export function listEntryStates(ws: WebSocket) {
  requestEntryStates(ws);
  return nextMessage(ws, (message) => message.type === "entry_states_listed");
}
