import { decodeId } from "../../src/server/db/do/uuid";
import { testId } from "../helpers/uuid";
import { mkdtempSync, readdirSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { createApiRequest } from "../helpers/api-client";
import { envelope } from "../helpers/metadata-envelope";
import { mutation, object, plan, transferClient } from "../helpers/v3-client";
import {
  signUpAndCreateVault,
  bootServer,
  bootSubprocessServer,
  killAndWaitForExit,
  connectSocket,
  nextMessage,
  sendHello,
  listEntryStates,
} from "./harness";

describe("self-hosted Bun runtime: end-to-end sync", () => {
  it("rejects a coordinator file restored under a different vault ID", async () => {
    const { dataDir, runtime, server } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const namespace = runtime.coordinatorNamespace;
    await namespace.getOrCreateRuntime(testId("restored")).ready;
    await namespace.closeAll();
    const db = new Database(path.join(dataDir, "vaults", testId("restored") + ".sqlite"));
    try {
      db.prepare(`INSERT INTO coordinator_state (id, vault_id, storage_limit_bytes)
				VALUES (1, unhex(?, '-'), 0)`).run(testId("original"));
    } finally {
      db.close(true);
    }

    await expect(namespace.getOrCreateRuntime(testId("restored")).ready).rejects.toThrow(
      /vault id mismatch/i,
    );
  });

  it("applies configured history retention to existing vaults after process restarts", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-retention-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    let owner: Awaited<ReturnType<typeof signUpAndCreateVault>> | undefined;
    const previousExpiries = new Map<string, number>();
    // Exercise the real env parser and entrypoint, including returning to the default.
    for (const days of [1, 90, 30, 1]) {
      const phase = previousExpiries.size;
      const running = await bootSubprocessServer(
        dataDir,
        days === 1
          ? {}
          : {
              VERSION_HISTORY_RETENTION_DAYS: String(days),
            },
      );
      onTestFinished(() => killAndWaitForExit(running.child));
      owner ??= await signUpAndCreateVault(running.api);
      const { token } = await running.api.issueSyncToken(
        owner.sessionCookie,
        owner.vaultId,
        testId("retention-device"),
      );
      const ws = await connectSocket(running.baseUrl, owner.vaultId, token);
      onTestFinished(() => ws.terminate());
      await sendHello(ws, "hello");
      const transfers = transferClient(
        createApiRequest(running.baseUrl, (req) => fetch(req)),
        token,
      );
      for (let revision = 0; revision < 2; revision++) {
        const file = {
          ...plan(
            { ...object("block", 48), blobId: testId(`blob-${phase}-${revision}`) },
            testId(`entry-${phase}`),
            revision,
          ),
          mutationId: testId(`m-${phase}-${revision}`),
        };
        expect((await transfers.begin(file)).status).toBe(200);
        ws.send(
          JSON.stringify({
            type: "commit_mutations",
            requestId: `commit-${phase}-${revision}`,
            mutations: [
              { ...mutation(file), encryptedMetadata: envelope(`encrypted-${revision}`) },
            ],
          }),
        );
        expect(
          await nextMessage(ws, (message) => message.type === "commit_mutations_committed"),
        ).toMatchObject({ results: [{ status: "accepted" }] });
      }
      ws.terminate();
      await killAndWaitForExit(running.child);
      const db = new Database(path.join(dataDir, "vaults", `${owner.vaultId}.sqlite`));
      try {
        expect(
          db.prepare("SELECT version_history_retention_days AS days FROM coordinator_state").get(),
        ).toEqual({ days });
        const rows = db
          .prepare(
            "SELECT hex(version_id) AS version_id, entry_id, captured_at, expires_at FROM entry_versions",
          )
          .all() as {
          version_id: string;
          entry_id: Buffer;
          captured_at: number;
          expires_at: number;
        }[];
        const fresh = rows.filter((row) => decodeId(row.entry_id) === testId(`entry-${phase}`));
        expect(fresh.length).toBeGreaterThan(0);
        for (const row of fresh) expect(row.expires_at - row.captured_at).toBe(days * 86_400_000);
        for (const [id, expiry] of previousExpiries) {
          expect(rows.find((row) => row.version_id === id)?.expires_at).toBe(expiry);
        }
        for (const row of fresh) previousExpiries.set(row.version_id, row.expires_at);
      } finally {
        db.close(true);
      }
    }
  }, 30_000);

  it("cleans orphaned upload parts before serving after a process crash", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-orphan-upload-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const first = await bootSubprocessServer(dataDir);
    onTestFinished(() => killAndWaitForExit(first.child));
    const blobDir = path.join(dataDir, "blobs");
    mkdirSync(path.join(blobDir, "vault"), { recursive: true });
    writeFileSync(path.join(blobDir, "vault", "complete"), "good");
    writeFileSync(path.join(blobDir, ".uploads", "interrupted.part"), "partial");
    await killAndWaitForExit(first.child);
    const second = await bootSubprocessServer(dataDir);
    onTestFinished(() => killAndWaitForExit(second.child));
    expect(
      readdirSync(path.join(blobDir, ".uploads")).filter((name) => name.endsWith(".part")),
    ).toEqual([]);
    expect(readFileSync(path.join(blobDir, "vault", "complete"), "utf8")).toBe("good");
  });

  it("survives a clean process restart without losing committed data", async () => {
    const first = await bootServer();

    const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
    const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
    const device = await connectSocket(first.baseUrl, vaultId, token);

    await sendHello(device, "hello");
    const transfers = transferClient(
      createApiRequest(first.baseUrl, (req) => fetch(req)),
      token,
    );
    const file = plan({ ...object("block", 48), blobId: testId("blob-1") }, testId("entry-1"), 0);
    expect((await transfers.begin(file)).status).toBe(200);
    device.send(
      JSON.stringify({
        type: "commit_mutations",
        requestId: "commit-1",
        mutations: [{ ...mutation(file), encryptedMetadata: envelope("ciphertext-before-crash") }],
      }),
    );
    await nextMessage(device, (message) => message.type === "commit_mutations_committed");

    // This is a *clean* shutdown (dispose() checkpoints and closes SQLite
    // properly) - it verifies that data persists across a normal restart.
    // It deliberately does NOT cover a mid-write SIGKILL, where the WAL
    // file is left uncheckpointed and `locking_mode=EXCLUSIVE` must let a
    // fresh process recover it - see the SIGKILL test below for that.
    device.terminate();
    await first.server.close();
    await first.runtime.dispose();

    // "Restart": open a brand new runtime against the same data directory,
    // as a fresh process would. The session cookie from before the crash
    // still works, since it's stored in the (also persisted) app DB.
    const second = await bootServer(first.dataDir);
    onTestFinished(() => rmSync(first.dataDir, { recursive: true, force: true }));
    onTestFinished(() => second.runtime.dispose());
    onTestFinished(() => second.server.close());

    const { token: token2 } = await second.api.issueSyncToken(
      sessionCookie,
      vaultId,
      testId("device-b"),
    );
    const device2 = await connectSocket(second.baseUrl, vaultId, token2);
    onTestFinished(() => device2.close());
    await sendHello(device2, "hello");
    const listed = await listEntryStates(device2);
    expect(listed).toMatchObject({
      entries: [
        {
          entryId: testId("entry-1"),
          revision: 1,
          encryptedMetadata: envelope("ciphertext-before-crash"),
        },
      ],
    });
  });

  it("survives a SIGKILL mid-session without corrupting the SQLite backend", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-sigkill-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));

    const first = await bootSubprocessServer(dataDir);
    onTestFinished(() => killAndWaitForExit(first.child));

    const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
    const { token } = await first.api.issueSyncToken(sessionCookie, vaultId, testId("device-a"));
    const device = await connectSocket(first.baseUrl, vaultId, token);
    await sendHello(device, "hello");
    const transfers = transferClient(
      createApiRequest(first.baseUrl, (req) => fetch(req)),
      token,
    );
    const file = plan({ ...object("block", 48), blobId: testId("blob-1") }, testId("entry-1"), 0);
    expect((await transfers.begin(file)).status).toBe(200);
    device.send(
      JSON.stringify({
        type: "commit_mutations",
        requestId: "commit-1",
        mutations: [
          { ...mutation(file), encryptedMetadata: envelope("ciphertext-before-sigkill") },
        ],
      }),
    );
    await nextMessage(device, (message) => message.type === "commit_mutations_committed");

    // No graceful shutdown at all: the OS tears the process down mid-flight,
    // leaving whatever the SQLite WAL/lock state happened to be at that
    // instant. `locking_mode = EXCLUSIVE` must release its OS-level lock
    // when the process dies (the OS does this automatically on exit), and
    // a fresh process must be able to open the file and replay the WAL.
    device.terminate();
    await killAndWaitForExit(first.child);

    const second = await bootSubprocessServer(dataDir);
    onTestFinished(() => killAndWaitForExit(second.child));

    const { token: token2 } = await second.api.issueSyncToken(
      sessionCookie,
      vaultId,
      testId("device-b"),
    );
    const device2 = await connectSocket(second.baseUrl, vaultId, token2);
    onTestFinished(() => device2.close());
    await sendHello(device2, "hello");
    const listed = await listEntryStates(device2);
    expect(listed).toMatchObject({
      entries: [
        {
          entryId: testId("entry-1"),
          revision: 1,
          encryptedMetadata: envelope("ciphertext-before-sigkill"),
        },
      ],
    });
  }, 30_000);
});
