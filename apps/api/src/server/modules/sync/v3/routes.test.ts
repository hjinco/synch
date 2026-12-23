import { uploadBody, type UploadSource } from "./upload-source";
import { socketServiceMock, testSocketSession } from "../../../../../test/helpers/coordinator";
import { createCoordinatorApi } from "../coordinator-api";
import { CoordinatorControlMessageHandler } from "../websocket/control-message-handler";
import {
  barrier,
  blockMutation,
  holdBody,
  routeFixture as fixture,
} from "../../../../../test/helpers/v3-route";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeAllTestSqliteCoordinators,
  DEFAULT_TEST_LIMITS,
} from "../../../../../test/helpers/sqlite-coordinator";
import { author } from "../../../../../test/helpers/vault-engine";
import {
  beginHeaders,
  child,
  id,
  json,
  mutation,
  object,
  plan,
} from "../../../../../test/helpers/v3-client";

afterEach(closeAllTestSqliteCoordinators);

function holdAlarm(scheduler: Awaited<ReturnType<typeof fixture>>["scheduler"]) {
  const gate = barrier();
  vi.spyOn(scheduler, "ensureArmed").mockImplementationOnce(gate.wait);
  return gate;
}

it("refuses to write a block after cancellation and reuse of both IDs during the alarm wait", async () => {
  const { client, engine, scheduler, blobStorage } = await fixture();
  const first = plan();
  const gate = holdAlarm(scheduler);
  const old = client.begin(first);
  await gate.started;
  try {
    expect((await client.cancel(first)).status).toBe(204);
    await engine.blobs.runGc();
    const next = { ...plan(object("manifest")), transferId: first.transferId };
    await json(client.begin(next, "block", 1));
    await json(client.declare(next, [child(first.root)]));
  } finally {
    gate.resume();
  }
  expect(await json(old, 409)).toMatchObject({ error: "invalid_object" });
  expect(await json(client.status(first))).toMatchObject({ children: [{ state: "missing" }] });
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it.each(["block", "member"])(
  "returns the same pending result when the first %s PUT loses its acknowledgement",
  async (kind) => {
    const { client, blobStorage } = await fixture();
    const block = object();
    const input = plan(kind === "block" ? block : object("manifest"));
    if (kind === "member") {
      await json(client.begin(input, "block", 1));
      await json(client.declare(input, [child(block)]));
    }
    blobStorage.putCiphertext.mockRejectedValueOnce(new Error("storage offline"));
    const send = () => (kind === "block" ? client.begin(input) : client.put(input, block));
    const pending = await json(send(), 202);
    expect(pending).toMatchObject({ objectState: "writing", phase: "open", changed: false });
    expect(await json(send(), 202)).toEqual(pending);
    expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
  },
);

it("does not overwrite a policy update received during first HTTP and socket initialization", async () => {
  const read = Promise.withResolvers<typeof DEFAULT_TEST_LIMITS>();
  const readInitialVaultLimits = vi.fn(() => read.promise);
  const { sqlite, engine, client, blobStorage } = await fixture({
    initialLimits: { readInitialVaultLimits },
  });
  sqlite.handle.exec("DELETE FROM coordinator_state");
  const first = client.begin(plan());
  await vi.waitFor(() => expect(readInitialVaultLimits).toHaveBeenCalledOnce());
  const socket = engine.connections.prepare("token", author.vaultId);
  const smaller = { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 40 };
  expect(await engine.vault.applyPolicy(author.vaultId, smaller)).toEqual({ applied: true });
  read.resolve(DEFAULT_TEST_LIMITS);
  await socket;
  expect(await json(first, 413)).toMatchObject({ error: "quota_exceeded" });
  expect(readInitialVaultLimits).toHaveBeenCalledOnce();
  expect(sqlite.unitOfWork.stores.state.readVaultLimits()).toMatchObject(smaller);
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it("releases a stalled upload and its queued retry on abort, leaving a resumable reservation", async () => {
  const { client, request, engine, blobStorage, scheduler } = await fixture();
  const input = plan();
  const headers = await beginHeaders(input);
  const url = `/v1/sync/transfers/${input.transferId}`;
  function pending() {
    const controller = new AbortController();
    const cancel = vi.fn();
    const started = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          started.resolve();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const init = { method: "PUT", headers, body, signal: controller.signal, duplex: "half" };
    return { response: request(url, init), controller, cancel, started: started.promise };
  }
  const first = pending();
  await first.started;
  const replay = vi.spyOn(scheduler, "ensureArmed");
  const queued = pending();
  await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
  queued.controller.abort();
  expect(await json(queued.response, 409)).toMatchObject({ error: "upload_cancelled" });
  first.controller.abort();
  expect(await json(first.response, 409)).toMatchObject({ error: "upload_cancelled" });
  expect(first.cancel).toHaveBeenCalledOnce();
  expect(queued.cancel).toHaveBeenCalledOnce();
  expect(await json(client.status(input))).toMatchObject({ root: { state: "missing" } });
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
  await engine.stopMaintenance();
});

it("checks the pause again after receiving the last ciphertext chunk", async () => {
  const { engine, request, blobStorage } = await fixture();
  const input = plan();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        engine.vault.setSyncPause(author.vaultId, "incident: pending write");
        controller.enqueue(input.root.bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: "PUT", headers: await beginHeaders(input), body, duplex: "half" };
  expect(await json(request(`/v1/sync/transfers/${input.transferId}`, init), 503)).toMatchObject({
    error: "sync_paused",
  });
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
  engine.vault.setSyncPause(author.vaultId, null);
  expect(await engine.uploads.status(author, { transferId: input.transferId })).toMatchObject({
    root: { state: "missing" },
  });
});

it("has no HTTP endpoint for a combined upload and commit", async () => {
  const { client, blobStorage, broadcastCursor } = await fixture();
  const input = plan();
  const file = mutation(input);
  const path = `transfers/${input.transferId}/commit`;
  const headers = {
    ...(await beginHeaders(input)),
    "x-synch-encrypted-metadata": Buffer.from(file.encryptedMetadata).toString("base64url"),
  };
  expect((await client.send(path, "PUT", input.root.bytes, headers)).status).toBe(404);
  expect((await client.send(path, "POST", JSON.stringify(file))).status).toBe(404);
  await json(client.status(input), 404);
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
  expect(broadcastCursor).not.toHaveBeenCalled();
});

it("keeps a pending binary upload unpublished until storage is confirmed", async () => {
  const { client, blobStorage, broadcastCursor, sqlite } = await fixture();
  const input = plan();
  blobStorage.putCiphertext.mockRejectedValueOnce(new Error("uncertain"));
  for (let i = 0; i < 2; i++) {
    expect(await client.submit(input)).toMatchObject({
      status: "pending",
      transferId: input.transferId,
    });
  }
  expect(sqlite.cursorStore.currentCursor()).toBe(0);
  expect(broadcastCursor).not.toHaveBeenCalled();
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

it("keeps a sealed block after publication rolls back and accepts a commit without another upload", async () => {
  const { client, engine, sqlite, broadcastCursor, blobStorage } = await fixture();
  const input = plan();
  sqlite.handle.exec(
    "CREATE TRIGGER fail_commit BEFORE INSERT ON mutation_receipts BEGIN SELECT RAISE(ABORT,'failed'); END",
  );
  expect(await client.submit(input)).toEqual({
    status: "failed",
    code: "internal_error",
    message: "file transfer failed",
  });
  sqlite.handle.exec("DROP TRIGGER fail_commit");
  expect(sqlite.cursorStore.currentCursor()).toBe(0);
  expect(sqlite.unitOfWork.stores.entries.readEntry(input.entryId)).toBeNull();
  expect(await json(client.status(input))).toMatchObject({ phase: "sealed" });
  expect(broadcastCursor).not.toHaveBeenCalled();
  const file = blockMutation(input);
  const {
    results: [saved],
    broadcastCursor: cursor,
  } = await engine.entries.commitV3(author, { mutations: [file] });
  expect(saved).toMatchObject({ status: "accepted", revision: 1, cursor: 1 });
  expect(cursor).toBe(1);
  expect(await client.submit(input)).toEqual(saved);
  expect(broadcastCursor).not.toHaveBeenCalled();
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

it.each(["committed", "collected", "reallocated", "different metadata", "cancelled"])(
  "resolves overlapping binary uploads by receipt only after a transfer is %s",
  async (scenario) => {
    const { client, engine, scheduler, blobStorage, broadcastCursor } = await fixture();
    const input = plan();
    const gate = holdAlarm(scheduler);
    const first = client.submit(input);
    await gate.started;
    try {
      if (scenario === "cancelled") {
        expect((await client.cancel(input)).status).toBe(204);
      } else {
        const changed =
          scenario === "different metadata" ? mutation(input).encryptedMetadata + " " : undefined;
        expect(await client.submit(input, changed)).toMatchObject({ revision: 1, cursor: 1 });
        if (scenario === "collected" || scenario === "reallocated") await engine.blobs.runGc();
        if (scenario === "reallocated") {
          const replacement = { ...plan(object("manifest")), transferId: input.transferId };
          await json(client.begin(replacement, "block", 1));
        }
      }
    } finally {
      gate.resume();
    }
    if (scenario === "cancelled") {
      expect(await first).toMatchObject({ code: "upload_closed" });
      expect(broadcastCursor).not.toHaveBeenCalled();
      expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
      return;
    }
    if (scenario === "different metadata") {
      expect(await first).toMatchObject({ code: "mutation_conflict" });
    } else {
      expect(await first).toMatchObject({ status: "accepted", revision: 1, cursor: 1 });
    }
    expect(broadcastCursor).toHaveBeenCalledExactlyOnceWith(1);
    expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
  },
);

it("rejects a cancelled binary upload even if a new reservation reuses the same live block and plan", async () => {
  const { client, engine, scheduler, broadcastCursor } = await fixture();
  const first = plan();
  await client.submit(first);
  const input = plan(first.root, first.entryId, 1);
  const gate = holdAlarm(scheduler);
  const old = client.submit(input, undefined, true);
  await gate.started;
  try {
    expect((await client.cancel(input)).status).toBe(204);
    await engine.blobs.runGc();
    await json(client.begin(input, undefined, 0, true));
  } finally {
    gate.resume();
  }
  expect(await old).toMatchObject({ code: "invalid_upload" });
  expect(broadcastCursor).toHaveBeenCalledExactlyOnceWith(1);
  expect(await client.submit(input, undefined, true)).toMatchObject({ revision: 2, cursor: 2 });
});

it.each([true, false])(
  "honors a pre-reservation DELETE only from the same device (same=%s)",
  async (same) => {
    const { client, engine, request, broadcastCursor } = await fixture();
    const first = plan();
    await client.submit(first);
    const input = plan(first.root, first.entryId, 1);
    const headers = await beginHeaders(input, undefined, 0, true);
    const gate = holdBody();
    const init = { method: "PUT", headers, body: gate.body, duplex: "half" };
    const old = request(`/v1/sync/transfers/${input.transferId}`, init);
    await gate.started;
    try {
      if (same) expect((await client.cancel(input)).status).toBe(204);
      else await engine.uploads.cancel({ ...author, localVaultId: id() }, input.transferId);
    } finally {
      gate.resume();
    }
    if (same) {
      expect(await json(old, 409)).toMatchObject({ error: "upload_cancelled" });
      expect(broadcastCursor).toHaveBeenCalledExactlyOnceWith(1);
      await json(client.status(input), 404);
    } else {
      expect(await json(old)).toMatchObject({ phase: "sealed" });
    }
  },
);

it("rejects a stale socket retry after cancellation and reallocation without blocking the rest of the batch", async () => {
  const { client, engine, scheduler, sqlite } = await fixture();
  const first = plan();
  await client.submit(first);
  const reuse = plan(first.root, first.entryId, 1);
  await json(client.begin(reuse, undefined, 0, true));
  const sibling = plan();
  await json(client.begin(sibling));
  const hashing = barrier();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (algorithm, bytes) => {
    await hashing.wait();
    return digest(algorithm, bytes);
  });
  const retry = engine.entries.commitV3(author, {
    mutations: [blockMutation(reuse), blockMutation(sibling)],
  });
  try {
    await hashing.started;
    expect((await client.cancel(reuse)).status).toBe(204);
    await engine.blobs.runGc();
    const upload = holdAlarm(scheduler);
    const metadata = mutation(reuse).encryptedMetadata + " ";
    const replacement = client.submit(reuse, metadata, true);
    try {
      await upload.started;
      hashing.resume();
      expect(await retry).toMatchObject({
        results: [{ code: "invalid_upload" }, { status: "accepted", cursor: 2 }],
      });
    } finally {
      upload.resume();
    }
    expect(await replacement).toMatchObject({ revision: 2, cursor: 3 });
    expect(sqlite.unitOfWork.stores.entries.readEntry(first.entryId)?.encryptedMetadata).toBe(
      metadata,
    );
  } finally {
    hashing.resume();
    spy.mockRestore();
  }
});

it("tracks a socket retry while it is queued behind an earlier frame", async () => {
  const { client, engine } = await fixture();
  const first = plan();
  await client.submit(first);
  const reuse = plan(first.root, first.entryId, 1);
  await json(client.begin(reuse, undefined, 0, true));
  const sockets = socketServiceMock(testSocketSession(author));
  const handler = new CoordinatorControlMessageHandler(sockets, createCoordinatorApi(engine));
  const gate = barrier();
  const pending = handler.enqueue(
    "socket",
    {
      type: "commit_mutations",
      requestId: "retry",
      mutations: [blockMutation(first), blockMutation(reuse)],
    },
    async (run) => {
      await gate.wait();
      await run();
    },
  );
  await gate.started;
  try {
    expect((await client.cancel(reuse)).status).toBe(204);
    await engine.blobs.runGc();
    await json(client.begin(reuse, undefined, 0, true));
  } finally {
    gate.resume();
  }
  await pending;
  expect(sockets.sendSocketMessage).toHaveBeenCalledWith(
    "socket",
    expect.objectContaining({
      type: "commit_mutations_committed",
      requestId: "retry",
      results: [
        expect.objectContaining({ status: "accepted", cursor: 1 }),
        expect.objectContaining({ code: "invalid_upload" }),
      ],
    }),
  );
  expect(sockets.broadcastExcept).not.toHaveBeenCalled();
  expect(await client.submit(reuse, mutation(reuse).encryptedMetadata + " ", true)).toMatchObject({
    status: "accepted",
    revision: 2,
    cursor: 2,
  });
});

it.each(["local", "worker"])("checks %s ciphertext length before opening storage", (mode) => {
  function read(hasBody: boolean, length: string | null) {
    const worker = mode === "worker";
    const request = new Request("https://example.org/", {
      method: "PUT",
      body: !worker && hasBody ? new Uint8Array(48) : null,
      headers: !worker && length !== null ? { "content-length": length } : {},
    });
    const source: UploadSource = {
      hasBody,
      length,
      isEmpty: vi.fn(),
      prepare: vi.fn(),
      put: vi.fn(),
      batch: vi.fn(),
      readBlock: vi.fn(),
    };
    return uploadBody(request, 48, worker ? source : undefined);
  }
  expect(() => read(false, "48")).toThrow("invalid_request");
  expect(() => read(true, "048")).toThrow("invalid_request");
  expect(() => read(true, "47")).toThrow("size_mismatch");
  expect(() => read(true, "49")).toThrow("size_mismatch");
  for (const length of [null, "48"]) {
    expect("put" in read(true, length)).toBe(mode === "worker");
  }
});
