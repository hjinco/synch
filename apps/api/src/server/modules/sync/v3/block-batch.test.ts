import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import {
  closeAllTestSqliteCoordinators,
  DEFAULT_TEST_LIMITS,
} from "../../../../../test/helpers/sqlite-coordinator";
import {
  batchBody,
  batchHeaders,
  id,
  json,
  object,
  plan,
  transferClient,
} from "../../../../../test/helpers/v3-client";
import {
  barrier,
  blockMutation,
  routeFixture as fixture,
} from "../../../../../test/helpers/v3-route";
import { SqliteUploadStore } from "../../../engine/adapters/sqlite/upload-store";
import { readBlockBatch } from "./block-batch";
import { bounded } from "./request";
import { SyncCoordinatorApplicationError, VerifiedBlock } from "../../../engine";
import { author } from "../../../../../test/helpers/vault-engine";

afterEach(closeAllTestSqliteCoordinators);

const path = "transfers/batch";
const url = `/v1/sync/${path}`;
const sealed = { status: "sealed", expiresAt: expect.any(Number) };
const rejected = (code: string) => ({ status: "rejected", code });
const pending = { status: "pending", expiresAt: expect.any(Number) };
const skipped = { status: "not_attempted" };
const plans = (count: number) => Array.from({ length: count }, () => plan());

it("rejects only collected IDs when many uploads expire while the batch body is pending", async () => {
  const clock = createTestRuntime();
  const { engine, client, request } = await fixture({ runtime: clock });
  const previous = plans(34);
  for (const item of previous) await json(client.begin(item));
  const { expiresAt } = await engine.uploads.status(author, previous[0]);
  clock.advanceTo(expiresAt - 5);
  const reused = { ...plan(), transferId: previous[0].transferId };
  const bytes = await batchBody([reused, plan()]);
  const gate = barrier();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await gate.wait();
        controller.enqueue(bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: "PUT", headers: batchHeaders, body, duplex: "half" };
  const response = request(url, init);
  await gate.started;
  try {
    clock.advanceTo(expiresAt + 1);
    await engine.blobs.runGc();
  } finally {
    gate.resume();
  }
  expect(await json(response)).toMatchObject({ results: [rejected("upload_cancelled"), sealed] });
  expect(await json(client.begin(reused))).toMatchObject({ phase: "sealed" });
});

it.each([null, 7, 8, 9])(
  "grows a fragmented batch on demand and validates declared size %s",
  async (declared) => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 8; i++) c.enqueue(Uint8Array.of(i));
        c.close();
      },
    });
    const headers = new Headers();
    if (declared !== null) headers.set("content-length", String(declared));
    const init = { method: "PUT", headers, body, duplex: "half" };
    const read = bounded(new Request("http://localhost/batch", init), 1048576);
    if (declared === null || declared === 8) {
      const bytes = await read;
      expect([...bytes]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(bytes.buffer.byteLength).toBe(8);
    } else {
      await expect(read).rejects.toThrow("invalid_request");
    }
  },
);

it("rejects malformed or ambiguous frames before reserving even the first item", async () => {
  const { client, engine, blobStorage } = await fixture();
  const [a, b] = plans(2);
  const body = await batchBody([a, b]);
  const send = (bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
    client.send(path, "PUT", bytes, { ...batchHeaders, ...headers });
  const invalid = async (bytes: Uint8Array<ArrayBuffer>, headers?: Record<string, string>) => {
    expect(await json(send(bytes, headers), 400)).toMatchObject({ error: "invalid_batch" });
  };
  for (const size of [0, 5, 6, 113, 221]) await invalid(body.subarray(0, size));
  for (const size of [222, body.length - 1])
    await invalid(body.subarray(0, size), { "content-length": String(size) });
  await invalid(Buffer.concat([body, Buffer.from([0])]), {
    "content-length": String(body.length + 1),
  });
  await invalid(await batchBody([]));
  await invalid(await batchBody([a]));
  await invalid(await batchBody([a, plan(object("block", 31))]));
  await invalid(await batchBody([a, { ...b, baseRevision: 2 ** 53 }]));
  await invalid(body, { "content-type": "application/json" });
  await invalid(body, { "content-encoding": "gzip" });
  await invalid(body, { "x-synch-encrypted-metadata": "opaque" });
  await invalid(body, { "content-length": String(body.length + 1) });
  await invalid(body, { "content-length": String(body.length - 1) });
  await invalid(body, { "content-length": "1e3" });
  for (const version of [49, 51]) {
    const magic = Buffer.from(body);
    magic[3] = version;
    await invalid(magic);
  }
  for (const offset of [6, 22, 38, 54]) {
    const copy = Buffer.from(body);
    copy.copy(copy, offset + 108, offset, offset + 16);
    await invalid(copy);
    copy[offset + 108 + 8] = 0x41;
    await invalid(copy);
  }
  for (const tooBig of [
    await batchBody(plans(257)),
    await batchBody([a, plan(object("block", 131073))]),
  ]) {
    expect(await json(send(tooBig), 413)).toMatchObject({ error: "batch_too_large" });
  }
  expect(
    await json(send(body, { "content-length": String(6 + 256 * (108 + 131072) + 1) }), 413),
  ).toMatchObject({ error: "batch_too_large" });
  expect((await client.send(path + "?commit=true", "PUT", body, batchHeaders)).status).toBe(400);
  expect((await client.send(path + "/commit", "PUT", body, batchHeaders)).status).toBe(404);
  expect((await client.status(a)).status).toBe(404);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it("handles fragmented descriptors, exact count, body and revision limits, charging only ciphertext", async () => {
  const { request, engine, blobStorage, broadcastCursor } = await fixture();
  const items = Array.from({ length: 32 }, (_, i) =>
    plan(object("block", i === 31 ? 32654 : 32660)),
  );
  const body = await batchBody(items);
  expect(body).toHaveLength(1048576);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < 3500; ++i) controller.enqueue(body.subarray(i, i + 1));
      controller.enqueue(body.subarray(3500));
      controller.close();
    },
  });
  const init = { method: "PUT", body: stream, headers: batchHeaders, duplex: "half" };
  expect(await json(request(url, init))).toMatchObject({ results: items.map(() => sealed) });
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(body.length - 6 - 108 * 32);
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(32);
  expect(broadcastCursor).not.toHaveBeenCalled();
  const stale = { ...plan(), baseRevision: Number.MAX_SAFE_INTEGER };
  const retry = await batchBody([stale, items[0]]);
  expect(
    await json(request(url, { method: "PUT", body: retry, headers: batchHeaders })),
  ).toMatchObject({ results: [rejected("stale_revision"), sealed] });
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(32);
});

it("releases a batch slot at the coordinator deadline even if a Worker callback has not returned", async () => {
  const runtime = createTestRuntime();
  const { engine, client, blobStorage } = await fixture({ runtime });
  const gate = barrier();
  const read = vi.fn(async (_signal: AbortSignal) => {
    await gate.wait();
    return [];
  });
  const pending = engine.uploads.putBatch(author, read, new AbortController().signal);
  await gate.started;
  runtime.advanceTo(30100);
  try {
    await expect(pending).rejects.toThrow("batch_timeout");
    expect(read.mock.calls[0][0].aborted).toBe(true);
    expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
    await Promise.all([json(client.batch(...plans(2))), json(client.batch(...plans(2)))]);
  } finally {
    gate.resume();
  }
});

// Pause admission independently of the number of storage requests in flight.
function pauseFifthItem() {
  const gate = barrier();
  const verify = VerifiedBlock.from;
  let count = 0;
  const spy = vi.spyOn(VerifiedBlock, "from").mockImplementation(async (...args) => {
    if (++count === 5) await gate.wait();
    return verify(...args);
  });
  return {
    started: gate.started,
    resume() {
      spy.mockRestore();
      gate.resume();
    },
  };
}

it("admits a third batch while two bodies stall, releases them on abort and timeout and bounds chunked reads", async () => {
  const runtime = createTestRuntime();
  const { client, request, blobStorage } = await fixture({ runtime });
  function stall() {
    const abort = new AbortController();
    const start = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          start.resolve();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const init = {
      method: "PUT",
      body,
      headers: batchHeaders,
      signal: abort.signal,
      duplex: "half",
    };
    return { start: start.promise, response: request(url, init), cancel, abort };
  }
  const a = stall();
  const b = stall();
  await Promise.all([a.start, b.start]);
  expect(await json(client.batch(...plans(2)))).toMatchObject({ results: [sealed, sealed] });
  a.abort.abort();
  expect(await json(a.response, 409)).toMatchObject({ error: "upload_cancelled" });
  expect(a.cancel).toHaveBeenCalledOnce();
  runtime.advanceTo(30100);
  expect(await json(b.response, 504)).toMatchObject({ error: "batch_timeout" });
  expect(b.cancel).toHaveBeenCalledOnce();
  blobStorage.putCiphertext.mockClear();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from([0x53, 0x42, 0x54, 0x32, 0x01, 0x01]));
      controller.enqueue(new Uint8Array(1));
    },
    cancel,
  });
  const init = { method: "PUT", body, headers: batchHeaders, duplex: "half" };
  expect(await json(request(url, init), 413)).toMatchObject({ error: "batch_too_large" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
  expect(await json(client.batch(...plans(2)))).toMatchObject({ results: [sealed, sealed] });
});

it("isolates a bad digest and an uncertain PUT, stops on quota, and shares single-PUT retries", async () => {
  const { engine, client, blobStorage } = await fixture({ runtime: createTestRuntime() });
  await engine.vault.applyPolicy(author.vaultId, {
    ...DEFAULT_TEST_LIMITS,
    storageLimitBytes: 128,
  });
  const [a, b, c, d] = plans(4);
  const e = plan(object("block", 32));
  const body = await batchBody([a, b, c, d, e]);
  body[6 + 108 + 76] ^= 1;
  blobStorage.putCiphertext.mockRejectedValueOnce(new Error("unconfirmed"));
  expect(await json(client.send(path, "PUT", body, batchHeaders))).toMatchObject({
    results: [pending, rejected("checksum_mismatch"), sealed, rejected("quota_exceeded"), skipped],
  });
  for (const item of [b, d, e]) expect((await client.status(item)).status).toBe(404);
  expect(await json(client.begin(a), 202)).toMatchObject({ phase: "open", objectState: "writing" });
  expect(await json(client.batch(c, a))).toMatchObject({ results: [sealed, pending] });
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(96);
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(2);
  expect(
    await engine.entries.commitV3(author, { mutations: [blockMutation(a), blockMutation(c)] }),
  ).toMatchObject({
    results: [rejected("upload_not_sealed"), { status: "accepted", cursor: 1 }],
  });
});

async function workerPlans(items: ReturnType<typeof plans>) {
  const request = new Request("http://localhost/batch", {
    method: "PUT",
    headers: batchHeaders,
    body: await batchBody(items),
  });
  return (await readBlockBatch(request, request.signal)).plans;
}

it.each(["sealed", "receipt"])(
  "does not report a %s replay before the Worker verifies the body",
  async (phase) => {
    const runtime = createTestRuntime();
    const { engine, client } = await fixture({ runtime });
    const items = plans(2);
    await json(client.batch(...items));
    if (phase === "receipt")
      await engine.entries.commitV3(author, { mutations: items.map(blockMutation) });
    const gate = barrier();
    const put = vi.fn();
    const batch = (await workerPlans(items)).map((plan) => ({
      plan,
      read: async () => ({ put, verifyWithoutPut: () => gate.wait() }),
    }));
    const result = engine.uploads.putBatch(author, async () => batch, new AbortController().signal);
    try {
      await gate.started;
      runtime.advanceTo(30100);
      expect(await result).toMatchObject([skipped, skipped]);
      expect(put).not.toHaveBeenCalled();
    } finally {
      gate.resume();
    }
  },
);

it("isolates an oversized corrupt Worker item even when there is no quota for it", async () => {
  const { engine } = await fixture();
  await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 64 });
  const items = [plan(object("block", 96)), plan()];
  const put = vi.fn(async () => "stored" as const);
  const verifyWithoutPut = vi.fn(async () => {
    throw new SyncCoordinatorApplicationError("checksum_mismatch");
  });
  const batch = (await workerPlans(items)).map((plan) => ({
    plan,
    read: async () => ({ put, verifyWithoutPut }),
  }));
  const result = await engine.uploads.putBatch(
    author,
    async () => batch,
    new AbortController().signal,
  );
  expect(result).toMatchObject([rejected("checksum_mismatch"), sealed]);
  expect(verifyWithoutPut).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(48);
});

it("retries quota admission after an earlier Worker block releases its reservation on BadDigest", async () => {
  const { engine, sqlite, client } = await fixture();
  await engine.vault.applyPolicy(author.vaultId, {
    ...DEFAULT_TEST_LIMITS,
    storageLimitBytes: 128,
  });
  const items = plans(4);
  const gate = barrier();
  const insert = vi.spyOn(SqliteUploadStore.prototype, "insert");
  const put = vi.fn(async (i: number) => {
    if (i === 1) {
      await gate.wait();
      return "checksum_mismatch" as const;
    }
    return "stored" as const;
  });
  const batch = (await workerPlans(items)).map((plan, i) => ({
    plan,
    read: async () => ({ put: () => put(i), verifyWithoutPut: vi.fn() }),
  }));
  const result = engine.uploads.putBatch(author, async () => batch, new AbortController().signal);
  try {
    await gate.started;
    await vi.waitFor(() =>
      expect(insert).toHaveBeenCalledWith(
        expect.objectContaining({ transferId: items[2].transferId }),
      ),
    );
  } finally {
    insert.mockRestore();
    gate.resume();
    await result;
  }
  expect(await result).toMatchObject([
    sealed,
    rejected("checksum_mismatch"),
    sealed,
    rejected("quota_exceeded"),
  ]);
  expect(put.mock.calls).toEqual([[0], [1], [2]]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(96);
  expect((await client.status(items[1])).status).toBe(404);
  expect(sqlite.unitOfWork.stores.objects.nextWriteAt()).toBeNull();
});

it("returns a bounded partial result at the deadline and never restarts an outstanding generation", async () => {
  const runtime = createTestRuntime();
  const { engine, client, blobStorage, sqlite } = await fixture({ runtime });
  const [a, b, c, d, e, f] = plans(6);
  const gate = barrier();
  const stalled = async () => {
    await gate.wait();
    return "stored" as const;
  };
  blobStorage.putCiphertext.mockResolvedValueOnce("stored").mockImplementation(stalled);
  const response = client.batch(a, b, c, d, e, f);
  try {
    await vi.waitFor(() => expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(6));
    expect(sqlite.sqlite.inTransaction).toBe(false);
    runtime.advanceTo(30100);
    expect(await json(response)).toMatchObject({
      results: [sealed, pending, pending, pending, pending, pending],
    });
    expect(await json(client.status(f))).toMatchObject({ root: { state: "writing" } });
    expect(await json(client.batch(e, d, c, b))).toMatchObject({
      results: [pending, pending, pending, pending],
    });
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(6);
  } finally {
    gate.resume();
  }
  await vi.waitFor(async () =>
    expect(await json(client.batch(b, c, d, e, f))).toMatchObject({
      results: [sealed, sealed, sealed, sealed, sealed],
    }),
  );
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(288);
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(6);
});

it("honors a device's DELETE while the frame is still arriving without affecting its siblings", async () => {
  const { request, client, engine, blobStorage } = await fixture();
  const [a, b] = plans(2);
  const bytes = await batchBody([a, b]);
  const gate = barrier();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        controller.enqueue(bytes.subarray(0, 222));
        await gate.wait();
        controller.enqueue(bytes.subarray(222));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: "PUT", body, headers: batchHeaders, duplex: "half" };
  const result = request(url, init);
  await gate.started;
  try {
    await client.cancel(a);
    await engine.uploads.cancel({ ...author, localVaultId: id() }, b.transferId);
  } finally {
    gate.resume();
  }
  expect(await json(result)).toMatchObject({ results: [rejected("upload_cancelled"), sealed] });
  expect((await client.status(a)).status).toBe(404);
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
  expect(await json(client.begin(a))).toMatchObject({ phase: "sealed" });
});

it.each(["collection", "cancellation", "conflict"])(
  "checks an earlier item's receipt after %s while another writes",
  async (event) => {
    const { client, engine, blobStorage } = await fixture();
    const [a, b] = plans(2);
    await json(client.begin(a));
    const gate = barrier();
    blobStorage.putCiphertext.mockImplementationOnce(async () => {
      await gate.wait();
      return "stored";
    });
    const response = client.batch(a, b);
    await gate.started;
    try {
      if (event === "conflict") {
        await engine.uploads.cancel(author, a.transferId);
        await engine.blobs.runGc();
        await client.submit({ ...plan(), mutationId: a.mutationId });
      } else {
        expect(
          await engine.entries.commitV3(author, { mutations: [blockMutation(a)] }),
        ).toMatchObject({ cursor: 1 });
        if (event === "collection") await engine.blobs.runGc();
        else await engine.uploads.cancel(author, a.transferId);
      }
    } finally {
      gate.resume();
    }
    const first =
      event === "conflict"
        ? rejected("upload_conflict")
        : { status: "receipt", revision: 1, cursor: 1 };
    expect(await json(response)).toMatchObject({ results: [first, sealed] });
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(event === "conflict" ? 3 : 2);
  },
);

it("replays receipts after cleanup across both PUT forms and rejects changed upload fingerprints", async () => {
  const { client, blobStorage, engine, sqlite } = await fixture();
  const [a, b] = plans(2);
  await json(client.begin(a));
  await json(client.batch(a, b));
  await engine.entries.commitV3(author, { mutations: [a, b].map(blockMutation) });
  await engine.blobs.runGc();
  for (const item of [a, b])
    expect(sqlite.unitOfWork.stores.uploads.read(item.transferId)).toBeNull();
  const receipt = { status: "receipt", revision: 1 };
  expect(await json(client.batch(b, a))).toMatchObject({
    results: [
      { ...receipt, cursor: 2 },
      { ...receipt, cursor: 1 },
    ],
  });
  expect(await json(client.begin(b))).toMatchObject({ phase: "receipt", revision: 1, cursor: 2 });
  const changed = { ...a, root: { ...a.root, bytes: new Uint8Array(a.root.sizeBytes).fill(3) } };
  for (const bad of [changed, { ...a, transferId: id() }, { ...a, baseRevision: 1 }]) {
    expect(await json(client.batch(bad, b))).toMatchObject({
      results: [rejected("upload_conflict"), receipt],
    });
    expect(await json(client.begin(bad), 409)).toMatchObject({ error: "upload_conflict" });
  }
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(2);
});

it.each(["expired", "paused", "revoked"])(
  "withholds results and stops admission after access is %s during I/O",
  async (mode) => {
    const runtime = createTestRuntime();
    const { client, engine, sqlite, blobStorage } = await fixture({
      runtime,
      readAccess: async () => ({
        suspended: false,
        grants: [{ userId: author.userId, accessVersion: 2 }],
      }),
      createVerifier: () => ({
        verifySyncToken: async () => ({
          ...author,
          sub: author.userId,
          displayName: "user",
          accessVersion: 1,
          socketExp: 100,
          exp: 1,
        }),
      }),
    });
    const items = plans(6);
    const gate = barrier();
    blobStorage.putCiphertext.mockImplementation(async () => {
      await gate.wait();
      return "stored";
    });
    const admission = pauseFifthItem();
    const result = client.batch(...items);
    try {
      await admission.started;
      await vi.waitFor(() => expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(4));
      if (mode === "expired") runtime.advanceTo(1000);
      else if (mode === "revoked") await engine.access.refreshSharing(author.vaultId);
      else engine.vault.setSyncPause(author.vaultId, "incident: pause during batch");
    } finally {
      admission.resume();
      gate.resume();
    }
    const error = await json(result, mode === "paused" ? 503 : 403);
    expect(error).not.toHaveProperty("results");
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(4);
    for (const item of items.slice(4))
      expect(sqlite.unitOfWork.stores.uploads.read(item.transferId)).toBeNull();
  },
);

it("allows quota cleanup between items without holding admission for the whole batch", async () => {
  const runtime = createTestRuntime();
  const { engine, client, blobStorage } = await fixture({ runtime });
  await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 96 });
  const old = plan();
  await json(client.begin(old));
  await client.cancel(old);
  runtime.advanceTo(31 * 60_000);
  const [a, b] = plans(2);
  expect(await json(client.batch(a, b))).toMatchObject({ results: [sealed, sealed] });
  expect(blobStorage.deleteMany).toHaveBeenCalledOnce();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(96);
  expect((await client.status(old)).status).toBe(404);
});

it("preserves a concurrent single-PUT receipt while the batch waits for its reservation alarm", async () => {
  const { engine, client, scheduler, blobStorage } = await fixture();
  const [a, b] = plans(2);
  const gate = barrier();
  vi.spyOn(scheduler, "ensureArmed").mockImplementationOnce(gate.wait);
  const result = client.batch(a, b);
  await gate.started;
  try {
    expect(await client.submit(a)).toMatchObject({ status: "accepted", cursor: 1 });
    await engine.blobs.runGc();
  } finally {
    gate.resume();
  }
  expect(await json(result)).toMatchObject({ results: [{ status: "receipt", cursor: 1 }, sealed] });
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(2);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(96);
});

it("does not treat a metadata-only receipt as evidence for a new block upload", async () => {
  const { client, engine, blobStorage } = await fixture();
  const original = plan();
  await client.submit(original);
  const rename = plan(original.root, original.entryId, 1);
  const metadata = { ...blockMutation(rename), transferId: undefined };
  expect(await engine.entries.commitV3(author, { mutations: [metadata] })).toMatchObject({
    results: [{ status: "accepted", revision: 2 }],
  });
  expect(await json(client.batch(rename, plan()))).toMatchObject({
    results: [rejected("upload_conflict"), sealed],
  });
  expect((await client.status(rename)).status).toBe(404);
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(2);
});

it("keeps a late batch from replacing a cancelled upload while other files continue", async () => {
  const { client, engine, blobStorage } = await fixture();
  const [a, b, c, d, e, f] = plans(6);
  const gate = barrier();
  blobStorage.putCiphertext.mockImplementation(async () => {
    await gate.wait();
    return "stored";
  });
  const admission = pauseFifthItem();
  const result = client.batch(a, b, c, d, e, f);
  try {
    await admission.started;
    await vi.waitFor(() => expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(4));
    await client.cancel(a);
    await client.cancel(e);
    expect((await client.status(e)).status).toBe(404);
  } finally {
    admission.resume();
    gate.resume();
  }
  const response = await json(result);
  expect(response).toMatchObject({
    results: [{ status: "rejected" }, sealed, sealed, sealed, rejected("upload_cancelled"), sealed],
  });
  expect((await client.status(e)).status).toBe(404);
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(5);
  expect(
    await engine.entries.commitV3(author, { mutations: [b, c, d, f].map(blockMutation) }),
  ).toMatchObject({ cursor: 4 });
});

it("overlaps a full batch with another device and a single PUT in one vault", async () => {
  const peerId = id();
  const { client, request, blobStorage, engine, sqlite } = await fixture({
    createVerifier: () => ({
      verifySyncToken: async (token) => ({
        ...author,
        sub: author.userId,
        displayName: "user",
        accessVersion: 1,
        socketExp: Number.MAX_SAFE_INTEGER,
        exp: Number.MAX_SAFE_INTEGER,
        localVaultId: token === "peer" ? peerId : author.localVaultId,
      }),
    }),
  });
  const peer = transferClient(request, "peer");
  const gate = barrier();
  let active = 0;
  let peak = 0;
  blobStorage.putCiphertext.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await gate.wait();
    active--;
    return "stored";
  });
  const first = plans(32);
  const second = plans(5);
  const extra = plan();
  const left = client.batch(...first);
  const right = peer.batch(...second);
  const transfer = (item: ReturnType<typeof plan>) =>
    sqlite.unitOfWork.stores.uploads.read(item.transferId);
  let single: Promise<Response>;
  try {
    await vi.waitFor(() => expect(active).toBe(37));
    expect(transfer(first[31])?.localVaultId).toBe(author.localVaultId);
    expect(transfer(second[4])?.localVaultId).toBe(peerId);
    single = client.begin(extra);
    await vi.waitFor(() => expect(active).toBe(38));
    expect(await json(client.status(extra))).toMatchObject({
      phase: "open",
      root: { state: "writing" },
    });
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(38);
  } finally {
    gate.resume();
  }
  expect(await json(single)).toMatchObject({ phase: "sealed" });
  expect(await json(left)).toMatchObject({ results: first.map(() => sealed) });
  expect(await json(right)).toMatchObject({ results: second.map(() => sealed) });
  expect(peak).toBe(38);
  expect(active).toBe(0);
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(38);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(38 * 48);
});

it("allows batches during maximum-size uploads and provider verification", async () => {
  const runtime = createTestRuntime();
  const { client, blobStorage, engine } = await fixture({ runtime });
  const full = object("block", 8 * 1024 * 1024 + 32);
  const other = { ...full, blobId: id() };
  const upload = barrier();
  const verify = barrier();
  const slowPut = async () => {
    await upload.wait();
    return "verify" as const;
  };
  blobStorage.putCiphertext.mockImplementationOnce(slowPut).mockImplementationOnce(slowPut);
  blobStorage.download.mockImplementation(async () => {
    await verify.wait();
    return new Response(full.bytes).body!;
  });
  const writes = [client.begin(plan(full)), client.begin(plan(other))];
  const items = plans(5);
  try {
    await vi.waitFor(() => expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(2));
    expect(await json(client.batch(...items.slice(0, 2)))).toMatchObject({
      results: [sealed, sealed],
    });
    upload.resume();
    await vi.waitFor(() => expect(blobStorage.download).toHaveBeenCalledTimes(2));
    expect(await json(client.batch(...items.slice(2)))).toMatchObject({
      results: [sealed, sealed, sealed],
    });
  } finally {
    upload.resume();
    verify.resume();
  }
  for (const write of writes) expect(await json(write)).toMatchObject({ phase: "sealed" });
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(7);
  expect(await json(client.batch(...items))).toMatchObject({ results: items.map(() => sealed) });
  expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(7);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(2 * full.sizeBytes + 5 * 48);
});

it.each(["abort", "timeout"])("stops before the first SBT2 ciphertext on %s", async (mode) => {
  const runtime = createTestRuntime();
  const { request, blobStorage } = await fixture({ runtime });
  const abort = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const cancel = vi.fn();
  const table = (await batchBody(plans(2))).subarray(0, 222);
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(table);
      },
      pull() {
        waiting.resolve();
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const init = { method: "PUT", body, headers: batchHeaders, signal: abort.signal, duplex: "half" };
  const pending = request(url, init);
  await waiting.promise;
  if (mode === "abort") abort.abort();
  else runtime.advanceTo(30100);
  expect(await json(pending, mode === "abort" ? 409 : 504)).toMatchObject({
    error: mode === "abort" ? "upload_cancelled" : "batch_timeout",
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it.each(["short", "trailing"])(
  "keeps only verified SBT2 items after a %s tail and retries once",
  async (mode) => {
    const { request, client, blobStorage } = await fixture();
    const [a, b, c] = plans(3);
    const bytes = await batchBody([a, b, c]);
    const first = 6 + 3 * 108 + a.root.sizeBytes;
    const gate = barrier();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          for (let i = 0; i < first; i++) controller.enqueue(bytes.subarray(i, i + 1));
          await gate.wait();
          controller.enqueue(bytes.subarray(first, mode === "short" ? -1 : undefined));
          if (mode === "trailing") controller.enqueue(Uint8Array.of(0));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const init = { method: "PUT", headers: batchHeaders, body, duplex: "half" };
    const response = request(url, init);
    await gate.started;
    try {
      await vi.waitFor(() => expect(blobStorage.putCiphertext).toHaveBeenCalledOnce());
    } finally {
      gate.resume();
    }
    expect(await json(response)).toMatchObject({
      results: [sealed, sealed, rejected("invalid_batch")],
    });
    expect((await client.status(c)).status).toBe(404);
    expect(await json(client.streamBatch(a, b, c))).toMatchObject({
      results: [sealed, sealed, sealed],
    });
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(3);
  },
);

it("bounds unread SBT2 writes by bytes and resumes when storage drains", async () => {
  const { request, blobStorage } = await fixture();
  const count = 12;
  const items = Array.from({ length: count }, () => plan(object("block", 131072)));
  const bytes = await batchBody(items);
  const gate = barrier();
  blobStorage.putCiphertext.mockImplementation(async () => {
    await gate.wait();
    return "stored";
  });
  let read = 0;
  const tableSize = 6 + 108 * count;
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(bytes.subarray(0, tableSize));
      },
      pull(c) {
        const start = tableSize + read++ * 131072;
        c.enqueue(bytes.subarray(start, start + 131072));
        if (read === count) c.close();
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: "PUT", headers: batchHeaders, body, duplex: "half" };
  const response = request(url, init);
  try {
    await vi.waitFor(() => expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(8));
    expect(read).toBe(8);
  } finally {
    gate.resume();
  }
  expect(await json(response)).toMatchObject({ results: items.map(() => sealed) });
  expect(read).toBe(count);
});

it("validates SBT2 metadata before reading any ciphertext", async () => {
  const { client, blobStorage } = await fixture();
  const [a, b] = plans(2);
  expect(await json(client.streamBatch(a, { ...b, entryId: a.entryId }), 400)).toMatchObject({
    error: "invalid_batch",
  });
  expect((await client.streamBatch(a, plan(object("block", 131073)))).status).toBe(413);
  expect((await client.streamBatch(...plans(257))).status).toBe(413);
  const body = await batchBody([a, b]);
  expect(
    (
      await client.send(path, "PUT", body.subarray(0, -1), {
        ...batchHeaders,
        "content-length": String(body.length - 1),
      })
    ).status,
  ).toBe(400);
  expect((await client.status(a)).status).toBe(404);
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it.each([
  [4, 6 + 256 * (108 + 131072) + 1],
  [6, 6 + 2 * (108 + 131072) + 1],
] as const)("rejects an impossible SBT2 length after %i bytes", async (read, size) => {
  const { request, blobStorage } = await fixture();
  const cancel = vi.fn();
  const header = (await batchBody(plans(2))).subarray(0, read);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(header);
    },
    cancel,
  });
  const headers = { ...batchHeaders, "content-length": String(size) };
  const init = { method: "PUT", body, headers, duplex: "half" };
  expect(await json(request(url, init), 413)).toMatchObject({ error: "batch_too_large" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it("rejects legacy SBT1 magic after 4 bytes without waiting for more input", async () => {
  const { request, blobStorage } = await fixture();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from("SBT1"));
    },
    cancel,
  });
  const init = { method: "PUT", body, headers: batchHeaders, duplex: "half" };
  expect(await json(request(url, init), 400)).toMatchObject({ error: "invalid_batch" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it.each([
  [6, 100],
  [222, 286],
])(
  "rejects a mismatched SBT2 length after %i bytes without waiting for EOF",
  async (read, declared) => {
    const { request, blobStorage } = await fixture();
    const cancel = vi.fn();
    const prefix = (await batchBody(plans(2))).subarray(0, read);
    expect(prefix.length).toBe(read);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(prefix);
      },
      cancel,
    });
    const headers = { ...batchHeaders, "content-length": String(declared) };
    const init = { method: "PUT", body, headers, duplex: "half" };
    expect(await json(request(url, init), 400)).toMatchObject({ error: "invalid_batch" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
  },
);
