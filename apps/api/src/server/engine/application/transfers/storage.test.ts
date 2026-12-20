import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import {
  objectRequest,
  restoredSessions,
  uploadPlan,
} from "../../../../../test/helpers/upload-sessions";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { testId } from "../../../../../test/helpers/uuid";
import { block, page } from "../../../../../test/helpers/v3-objects";
import { S3BlobObjectStorage } from "../../../../deploy/runtimes/bun/s3-object-storage";
import { LocalDiskBlobObjectStorage } from "../../../../deploy/runtimes/bun/local-disk-object-storage";
import {
  openExclusiveSqliteConnection,
  SqliteCoordinatorStorageHandle,
} from "../../../../deploy/runtimes/bun/storage-handle";
import { blobObjectKey } from "../../../platform/blob/object-key";
import { V3_UPLOAD_IDLE_MS } from "../../domain/blobs/v3-objects";
import { settleWrite } from "./settlement";

afterEach(closeAllTestSqliteCoordinators);

const bytes = new Uint8Array(64).fill(81);
const body = (data = bytes) => new Response(data).body!;
async function fixture() {
  const f = await createGcFixture();
  const { uploads } = f.engine;
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const plan = { ...uploadPlan("disk"), checksum };
  await uploads.begin(author, plan);
  const input = { ...objectRequest(plan), checksum };
  const { objects, uploads: sessions } = f.sqlite.unitOfWork.stores;
  const row = () => objects.read(input.blobId)!;
  const transfer = () => sessions.read(input.transferId);
  const key = blobObjectKey(author.vaultId, input.blobId, {
    kind: "block",
    generation: row().storageGeneration,
  });
  const put = (stream = body()) => uploads.put(author, input, stream);
  const recover = async () => {
    f.clock.advanceTo(objects.nextWriteAt()!);
    await f.engine.maintenance.run();
  };
  return { ...f, row, transfer, key, input, put, plan, recover, uploads, checksum };
}

it("pins before dispatch, avoids a second PUT during a slow write and drains on shutdown", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<"stored">();
  f.blobStorage.putCiphertext.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const pending = f.put();
  await started.promise;
  await vi.waitFor(() => expect(f.alarm.getAlarm()).toBe(f.row().ioUntil));
  expect(f.sqlite.sqlite.inTransaction).toBe(false);
  expect(f.row().ioUntil).toBeGreaterThan(f.clock.now());
  expect(f.blobStorage.putCiphertext).toHaveBeenCalledWith(f.key, bytes, f.checksum);
  const first = f.row().ioUntil!;
  await f.recover();
  expect(f.row().ioUntil).toBeGreaterThan(first);
  expect(f.blobStorage.download).not.toHaveBeenCalled();
  expect(await f.put()).toMatchObject({ phase: "open", root: { state: "writing" } });
  const stopped = vi.fn();
  const shutdown = f.engine.stopMaintenance().then(stopped);
  await expect(f.put()).rejects.toThrow("not_found");
  expect(stopped).not.toHaveBeenCalled();
  finish.resolve("stored");
  expect(await pending).toMatchObject({ phase: "sealed", missingCount: 0 });
  await shutdown;
  expect(f.row().ioUntil).toBeNull();
  expect(f.usage()).toBe(64);
  expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(1);
});

it("pins the verified Worker stream before completion and recovers a lost RPC reply by generation", async () => {
  const f = await fixture();
  const prepare = vi.fn(async () => {
    expect(f.row().ioUntil).toBeNull();
    expect(f.sqlite.sqlite.inTransaction).toBe(false);
  });
  let pinned: number | null = null;
  const put = vi.fn(async () => {
    pinned = f.row().ioUntil;
    throw new Error("RPC reply lost after R2 persisted the bytes");
  });
  const upload = () => f.uploads.put(author, f.input, { prepare, put });
  expect(await upload()).toMatchObject({ objectState: "writing", changed: false });
  expect(pinned).toBeGreaterThan(f.clock.now());
  expect(prepare).toHaveBeenCalledExactlyOnceWith(f.key, bytes.length, f.checksum);
  expect(put).toHaveBeenCalledExactlyOnceWith(f.key, bytes.length, f.checksum);
  f.blobStorage.download.mockResolvedValueOnce(null).mockResolvedValueOnce(body());
  await f.recover();
  expect(await upload()).toMatchObject({ objectState: "writing", changed: false });
  await f.recover();
  expect(await upload()).toMatchObject({ phase: "sealed", changed: false });
  expect(prepare).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
  expect(f.blobStorage.putCiphertext).not.toHaveBeenCalled();
  expect(f.usage()).toBe(bytes.length);
});

it("lets recovery reconcile a Worker that never acknowledges the final write", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<"stored">();
  const pending = f.uploads.put(author, f.input, {
    put() {
      started.resolve();
      return late.promise;
    },
  });
  await started.promise;
  f.clock.advanceTo(f.clock.now() + 60_001);
  expect(await pending).toMatchObject({ objectState: "writing", changed: false });
  f.blobStorage.download.mockResolvedValueOnce(body());
  await f.engine.maintenance.run();
  expect(f.transfer()).toMatchObject({ phase: "sealed" });
  late.resolve("stored");
  expect(f.usage()).toBe(bytes.length);
});

it("never finishes a Worker stream if persisting the write pin fails", async () => {
  const f = await fixture();
  const prepare = vi.fn(async () => {});
  const put = vi.fn(async () => "stored" as const);
  f.sqlite.handle
    .exec(`CREATE TRIGGER fail_io BEFORE INSERT ON maintenance_jobs WHEN NEW.key = 'blob_io'
		BEGIN SELECT RAISE(ABORT, 'cannot persist'); END`);
  await expect(f.uploads.put(author, f.input, { prepare, put })).rejects.toThrow();
  expect(prepare).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
  expect(f.row().ioUntil).toBeNull();
});

it("rolls back the pin when the recovery job cannot be recorded", async () => {
  const f = await fixture();
  f.sqlite.handle
    .exec(`CREATE TRIGGER fail_io BEFORE INSERT ON maintenance_jobs WHEN NEW.key = 'blob_io'
		BEGIN SELECT RAISE(ABORT, 'cannot persist'); END`);
  await expect(f.put()).rejects.toThrow();
  expect(f.row().ioUntil).toBeNull();
  expect(f.blobStorage.putCiphertext).not.toHaveBeenCalled();
  expect(f.transfer()?.missingCount).toBe(1);
});

it.each([63, 65, 64])("rejects invalid %i-byte data before issuing storage I/O", async (size) => {
  const f = await fixture();
  await expect(f.put(body(new Uint8Array(size)))).rejects.toThrow(
    size === 64 ? "checksum_mismatch" : "size_mismatch",
  );
  expect(f.row().ioUntil).toBeNull();
  expect(f.blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it("rechecks admission after reading, including interrupted bodies and cancellation", async () => {
  const f = await fixture();
  await expect(
    f.put(
      new ReadableStream({
        start(c) {
          c.error(new Error("reset"));
        },
      }),
    ),
  ).rejects.toThrow("reset");
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const pending = f.put(
    new ReadableStream({
      start(c) {
        controller = c;
      },
    }),
  );
  await f.uploads.cancel(author, f.plan.transferId);
  controller.enqueue(bytes);
  controller.close();
  await expect(pending).rejects.toThrow("upload_closed");
  expect(f.row().ioUntil).toBeNull();
  expect(f.blobStorage.putCiphertext).not.toHaveBeenCalled();
});

it("recovers a lost response after multiple uncertain reads, charging and sealing only once", async () => {
  const f = await fixture();
  f.blobStorage.putCiphertext.mockRejectedValueOnce(new Error("lost"));
  await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
  const first = f.row().ioUntil!;
  f.blobStorage.download
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce(
      new ReadableStream({
        start(c) {
          c.error(new Error("truncated"));
        },
      }),
    )
    .mockResolvedValueOnce(body());
  await f.recover();
  const second = f.row().ioUntil!;
  expect(second).toBeGreaterThan(first);
  await f.recover();
  expect(f.row().ioUntil! - second).toBeGreaterThan(second - first);
  await f.recover();
  expect(await f.put()).toMatchObject({ phase: "open", root: { state: "writing" } });
  expect(f.transfer()?.expiresAt).toBe(100 + V3_UPLOAD_IDLE_MS);
  await f.recover();
  expect(f.row()).toMatchObject({ state: "live", ioUntil: null });
  expect(f.transfer()).toMatchObject({ phase: "sealed", missingCount: 0 });
  expect(f.blobStorage.download.mock.calls.map(([key]) => key)).toEqual(Array(4).fill(f.key));
  const sealed = f.transfer();
  f.clock.advanceTo(f.clock.now() + 10);
  expect(await f.put()).toMatchObject({ phase: "sealed" });
  expect(f.transfer()).toEqual(sealed);
  expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(1);
  expect(f.sqlite.cursorStore.currentCursor()).toBe(0);
  expect(f.usage()).toBe(64);
});

it.each(["headers", "body"])(
  "times out stalled %s, preserves the pin and lets socket expiry run",
  async (stage) => {
    const f = await fixture();
    f.blobStorage.putCiphertext.mockRejectedValueOnce(new Error("lost"));
    await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
    const due = f.row().ioUntil!;
    f.sqlite.unitOfWork.stores.maintenance.enqueueEarlier("socket_expiry", due, due);
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<ReadableStream<Uint8Array>>();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          started.resolve();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    f.blobStorage.download.mockImplementationOnce(async () => {
      if (stage === "body") return stream;
      started.resolve();
      return late.promise;
    });
    const pass = f.recover();
    await started.promise;
    f.clock.advanceTo(due + 10_000);
    await pass;
    expect(f.blobStorage.download.mock.calls[0][1]?.aborted).toBe(true);
    expect(
      f.sqlite.handle
        .exec("SELECT key FROM maintenance_jobs WHERE key = 'socket_expiry'")
        .toArray(),
    ).toEqual([]);
    expect(f.row().ioUntil).toBeGreaterThan(f.clock.now());
    expect(f.transfer()?.phase).toBe("open");
    expect(f.usage()).toBe(64);
    if (stage === "headers") late.resolve(stream);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    f.blobStorage.download.mockResolvedValueOnce(body());
    await f.recover();
    expect(f.transfer()?.phase).toBe("sealed");
  },
);

it("keeps the purge retryable through a late PUT and a partial prefix deletion", async () => {
  const f = await fixture();
  f.blobStorage.putCiphertext.mockRejectedValueOnce(new Error("lost"));
  await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
  const purge = () => f.engine.vault.purge(author.vaultId);
  const remove = vi.spyOn(f.blobStorage, "deleteByPrefix");
  await expect(purge()).rejects.toThrow("object_write_pending");
  expect(remove).not.toHaveBeenCalled();
  expect(f.row().ioUntil).not.toBeNull();
  expect(f.usage()).toBe(64);
  await expect(f.put()).rejects.toThrow("not_found");

  f.objects.add(f.key);
  remove.mockImplementationOnce(async () => {
    f.objects.delete(f.key);
    throw new Error("partial deletion");
  });
  await expect(purge()).rejects.toThrow("partial deletion");
  expect(f.row().ioUntil).toBeNull();
  expect(f.transfer()?.phase).toBe("open");
  await purge();
  expect(remove).toHaveBeenCalledTimes(2);
  expect(f.sqlite.cursorStore.readVaultId()).toBeNull();
});

it("overlaps full-sized PUTs, rechecks cancellations and skips duplicate reads", async () => {
  const f = await fixture();
  const second = { ...uploadPlan("second"), checksum: f.checksum };
  const third = { ...uploadPlan("third"), checksum: f.checksum };
  for (const item of [second, third]) item.root.sizeBytes = 8 * 1024 * 1024 + 32;
  await f.uploads.begin(author, second);
  await f.uploads.begin(author, third);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const first = f.put(
    new ReadableStream({
      start(c) {
        controller = c;
      },
    }),
  );
  const retryBody = body();
  const retryReader = vi.spyOn(retryBody, "getReader");
  const retry = f.put(retryBody);
  let other!: ReadableStreamDefaultController<Uint8Array>;
  const concurrent = f.uploads.put(
    author,
    { ...objectRequest(second), checksum: f.checksum },
    new ReadableStream({
      start(c) {
        other = c;
      },
    }),
  );
  const gate = Promise.withResolvers<void>();
  const prepare = vi.fn(() => gate.promise);
  const put = vi.fn();
  const thirdWrite = f.uploads.put(
    author,
    { ...objectRequest(third), checksum: f.checksum },
    { prepare, put },
  );
  await f.uploads.cancel(author, third.transferId);
  expect(prepare).toHaveBeenCalledOnce();
  expect(retryReader).not.toHaveBeenCalled();
  other.error(new Error("interrupted"));
  await expect(concurrent).rejects.toThrow("interrupted");
  gate.resolve();
  await expect(thirdWrite).rejects.toThrow("upload_closed");
  controller.enqueue(bytes);
  controller.close();
  expect(await first).toMatchObject({ changed: true });
  expect(await retry).toMatchObject({ changed: false, phase: "sealed" });
  expect(put).not.toHaveBeenCalled();
  expect(retryReader).not.toHaveBeenCalled();
  expect(f.blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

function fragmentedBody() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      source = c;
    },
    cancel,
  });
  return { stream, source, cancel };
}

async function diskFixture() {
  const f = await fixture();
  const dir = await mkdtemp(path.join(tmpdir(), "synch-durable-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const disk = new LocalDiskBlobObjectStorage(dir);
  await disk.initialize();
  const parts = path.join(dir, ".uploads");
  const { uploads, stores } = restoredSessions(f.sqlite.handle, f.clock.now, disk);
  return { ...f, disk, parts, uploads, stores };
}

it("persists only the bytes covered by the checksum even if the producer reuses its buffer", async () => {
  const f = await diskFixture();
  const chunk = bytes.slice();
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        await Promise.resolve();
        c.enqueue(chunk);
        c.close();
        queueMicrotask(() => chunk.fill(0));
      },
    },
    { highWaterMark: 0 },
  );
  await expect(f.uploads.put(author, f.input, stream)).resolves.toMatchObject({ phase: "sealed" });
  expect(new Uint8Array(await new Response(await f.disk.download(f.key)).arrayBuffer())).toEqual(
    bytes,
  );
});

it.each(["complete", "cancel", "abort", "invalid", "rollback"])(
  "streams into a private part and cleans up on %s",
  async (action) => {
    const f = await diskFixture();
    const { source, stream, cancel } = fragmentedBody();
    const controller = new AbortController();
    const write = f.uploads.put(author, f.input, stream, controller.signal);
    source.enqueue(bytes.subarray(0, 47));
    await vi.waitFor(async () => {
      const [name] = await readdir(f.parts);
      expect((await stat(path.join(f.parts, name))).size).toBe(47);
    });
    expect(await f.disk.exists(f.key)).toBe(false);
    expect(f.row().ioUntil).toBeNull();
    if (action === "rollback") {
      f.sqlite.handle
        .exec(`CREATE TRIGGER fail_io BEFORE INSERT ON maintenance_jobs WHEN NEW.key = 'blob_io'
			BEGIN SELECT RAISE(ABORT, 'cannot persist'); END`);
    }
    if (action === "cancel") await f.uploads.cancel(author, f.input.transferId);
    if (action === "abort") {
      controller.abort();
      await expect(write).rejects.toThrow("upload_cancelled");
      expect(cancel).toHaveBeenCalledOnce();
    } else {
      source.enqueue(action === "invalid" ? new Uint8Array(17) : bytes.subarray(47));
      source.close();
      if (action === "complete") {
        await expect(write).resolves.toMatchObject({ phase: "sealed" });
        expect(
          new Uint8Array(await new Response(await f.disk.download(f.key)).arrayBuffer()),
        ).toEqual(bytes);
      } else if (action === "rollback") {
        await expect(write).rejects.toThrow();
      } else {
        await expect(write).rejects.toThrow(
          action === "invalid" ? "checksum_mismatch" : "upload_closed",
        );
      }
    }
    expect(await f.disk.exists(f.key)).toBe(action === "complete");
    expect(await readdir(f.parts)).toEqual([]);
    expect(f.row().ioUntil).toBeNull();
  },
);

it.each(["ack", "verify", "lost", "cancel"])(
  "streams a signed PUT but withholds completion until the pin (%s)",
  async (mode) => {
    const f = await fixture();
    const data: Buffer[] = [];
    const methods: string[] = [];
    let headers: Record<string, unknown> = {};
    let pinned: number | null = null;
    const server = createServer((request, response) => {
      methods.push(request.method!);
      if (request.method === "GET") {
        response.write(bytes.subarray(0, 6));
        response.end(bytes.subarray(6));
        return;
      }
      headers = request.headers;
      request.on("data", (chunk) => data.push(chunk));
      request.on("end", () => {
        pinned = f.row().ioUntil;
        if (mode === "lost") return response.destroy();
        if (mode === "ack")
          response.setHeader("x-amz-checksum-sha256", String(headers["x-amz-checksum-sha256"]));
        response.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test address");
    const s3 = new S3BlobObjectStorage({
      endpoint: `http://127.0.0.1:${address.port}`,
      bucket: "objects",
      accessKeyId: "test",
      secretAccessKey: "test",
    });
    const { uploads } = restoredSessions(f.sqlite.handle, f.clock.now, s3);
    const { source, stream } = fragmentedBody();
    const write = uploads.put(author, f.input, stream);
    source.enqueue(bytes.subarray(0, 17));
    await vi.waitFor(() => expect(Buffer.concat(data).length).toBe(17));
    source.enqueue(bytes.subarray(17));
    await vi.waitFor(() => expect(Buffer.concat(data).length).toBe(63));
    expect(f.row().ioUntil).toBeNull();
    expect(headers).toMatchObject({
      "content-length": "64",
      "x-amz-checksum-sha256": Buffer.from(f.checksum).toString("base64"),
      authorization: expect.stringContaining("x-amz-checksum-sha256"),
    });
    if (mode === "cancel") await uploads.cancel(author, f.input.transferId);
    source.close();
    if (mode === "cancel") {
      await expect(write).rejects.toThrow("upload_closed");
      expect(f.row().ioUntil).toBeNull();
      expect(Buffer.concat(data).length).toBe(63);
      return;
    }
    await expect(write).resolves.toMatchObject({ phase: mode === "lost" ? "open" : "sealed" });
    expect(pinned).toBeGreaterThan(0);
    expect(Buffer.concat(data)).toEqual(Buffer.from(bytes));
    if (mode === "lost") {
      f.clock.advanceTo(f.row().ioUntil!);
      await uploads.recoverWrites(f.clock.now());
      expect(f.transfer()?.phase).toBe("sealed");
    }
    expect(methods).toEqual(mode === "ack" ? ["PUT"] : ["PUT", "GET"]);
    expect(f.row().ioUntil).toBeNull();
  },
);

it("requires a durable local rename on both the initial PUT and recovery", async () => {
  const { uploads, stores, disk, ...f } = await diskFixture();
  const flush = vi
    .spyOn(disk, "ensureDurable")
    .mockRejectedValueOnce(new Error("directory sync failed"))
    .mockRejectedValueOnce(new Error("still unavailable"));
  await expect(uploads.put(author, f.input, body())).resolves.toMatchObject({
    objectState: "writing",
    changed: false,
  });
  expect(await disk.exists(f.key)).toBe(true);
  for (const phase of ["open", "sealed"]) {
    f.clock.advanceTo(stores.objects.nextWriteAt()!);
    await uploads.recoverWrites(f.clock.now());
    expect(f.transfer()?.phase).toBe(phase);
  }
  expect(flush.mock.calls).toEqual([[f.key], [f.key], [f.key]]);
  expect(f.row().ioUntil).toBeNull();
});

it.each([63, 64, 65])(
  "retires mismatched stored data (%i bytes) and releases the charge only after GC",
  async (size) => {
    const f = await fixture();
    f.blobStorage.putCiphertext.mockResolvedValueOnce("verify");
    f.blobStorage.download.mockResolvedValueOnce(body(new Uint8Array(size)));
    await expect(f.put()).rejects.toThrow("stored_object_mismatch");
    expect(f.transfer()?.phase).toBe("closed");
    expect(f.row()).toMatchObject({ ioUntil: null, deleteAfter: f.clock.now() });
    expect(f.usage()).toBe(64);
    await f.engine.blobs.runGc();
    expect(f.usage()).toBe(0);
    expect(f.blobStorage.deleteMany).toHaveBeenCalledWith([f.key]);
  },
);

it("survives reopening SQLite, permits an identical retry only after proven absence and ignores stale evidence", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "synch-v3-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const disk = new LocalDiskBlobObjectStorage(directory);
  await disk.initialize();
  const f = await fixture();
  f.blobStorage.putCiphertext.mockRejectedValueOnce(new Error("stopped"));
  await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
  const at = f.row().ioUntil!;
  const [old] = f.sqlite.unitOfWork.stores.objects.dueWrites(at, 1);
  await f.engine.stopMaintenance();
  const file = f.sqlite.sqlite.filename;
  f.sqlite.sqlite.close(true);
  const db = openExclusiveSqliteConnection(file);
  try {
    f.clock.advanceTo(at);
    const handle = new SqliteCoordinatorStorageHandle(db);
    const { uploads, stores } = restoredSessions(handle, f.clock.now, disk);
    expect(handle.exec("SELECT due_at FROM maintenance_jobs WHERE key = 'blob_io'").one()).toEqual({
      due_at: at,
    });
    await uploads.recoverWrites(at);
    expect(stores.objects.read(old.blobId)?.ioUntil).toBeNull();
    const changed = { ...f.input, checksum: new Uint8Array(32) };
    await expect(uploads.put(author, changed, body())).rejects.toThrow("checksum_mismatch");
    const sync = disk.ensureDurable.bind(disk);
    const flush = vi.spyOn(disk, "ensureDurable").mockImplementationOnce(async (key) => {
      expect(stores.objects.read(old.blobId)?.ioUntil).toBeGreaterThan(at);
      expect(settleWrite(stores, old, "mismatch", at)).toBe("stale");
      expect(settleWrite(stores, old, "stored", at)).toBe("stale");
      return sync(key);
    });
    const fragmented = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 1));
        c.enqueue(bytes.slice(1));
        c.close();
      },
    });
    expect(await uploads.put(author, f.input, fragmented)).toMatchObject({ phase: "sealed" });
    expect(flush).toHaveBeenCalledExactlyOnceWith(f.key);
    expect(new Uint8Array(await new Response(await disk.download(f.key)).arrayBuffer())).toEqual(
      bytes,
    );
    expect(stores.state.readStorageUsedBytes()).toBe(64);
  } finally {
    db.close(true);
  }
});

it("does not confirm after expiry even when storage succeeds", async () => {
  const f = await fixture();
  f.blobStorage.putCiphertext.mockImplementationOnce(async () => {
    f.clock.advanceTo(f.transfer()!.expiresAt);
    return "stored";
  });
  await expect(f.put()).rejects.toThrow("upload_expired");
  expect(f.row()).toMatchObject({ state: "staged", ioUntil: null, deleteAfter: f.clock.now() });
  expect(f.transfer()?.phase).toBe("open");
  await f.engine.blobs.runGc();
  expect(f.usage()).toBe(0);
});

it("protects an unresolved child after cancellation, session cleanup and edge detachment", async () => {
  const f = await fixture();
  const plan = uploadPlan("orphan", "block", 1);
  const child = block(testId("child"));
  const { transferId } = plan;
  await f.uploads.begin(author, plan);
  await f.uploads.declare(author, {
    transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [child],
  });
  f.blobStorage.putCiphertext.mockRejectedValueOnce(new Error("timeout"));
  const request = { ...objectRequest(plan, child), checksum: f.checksum };
  await expect(f.uploads.put(author, request, body())).resolves.toMatchObject({
    objectState: "writing",
    changed: false,
  });
  await f.uploads.cancel(author, transferId);
  await f.engine.blobs.runGc();
  const { objects, uploads } = f.sqlite.unitOfWork.stores;
  expect(uploads.read(transferId)).toBeNull();
  expect(objects.read(plan.root.blobId)).toBeNull();
  expect(objects.read(child.blobId)?.ioUntil).not.toBeNull();
  expect(f.usage()).toBe(128);
  f.blobStorage.download.mockResolvedValueOnce(null).mockResolvedValueOnce(body());
  await f.recover();
  await f.engine.blobs.runGc();
  expect(f.usage()).toBe(128);
  await f.recover();
  expect(objects.read(child.blobId)?.state).toBe("staged");
  await f.engine.blobs.runGc();
  expect(f.usage()).toBe(64);
  expect(objects.read(child.blobId)).toBeNull();
});

it("recovers a paged upload in dependency order and still requires explicit seal", async () => {
  const f = await fixture();
  const plan = uploadPlan("manifest", "page", 1);
  const p = page(testId("page"));
  const b = block(testId("block"));
  const { transferId } = plan;
  await f.uploads.begin(author, plan);
  await f.uploads.declare(author, {
    transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [p],
  });
  await f.uploads.declare(author, { transferId, parentId: p.blobId, batch: 0, children: [b] });
  f.blobStorage.putCiphertext.mockRejectedValue(new Error("lost"));
  f.blobStorage.download.mockImplementation(async () => body());
  const send = (spec: typeof plan.root, pageId?: string) =>
    f.uploads.put(author, { ...objectRequest(plan, spec, pageId), checksum: f.checksum }, body());
  await expect(send(p)).rejects.toThrow("page_incomplete");
  await expect(send(b)).rejects.toThrow("invalid_object_path");
  for (const [spec, parent, dir] of [
    [b, p.blobId, "blocks"],
    [p, undefined, "pages"],
    [plan.root, undefined, "manifests"],
  ] as const) {
    await expect(send(spec, parent)).resolves.toMatchObject({
      objectState: "writing",
      changed: false,
    });
    const row = f.sqlite.unitOfWork.stores.objects.read(spec.blobId)!;
    expect(f.blobStorage.putCiphertext.mock.lastCall?.[0]).toBe(
      `${author.vaultId}/v3/${dir}/${spec.blobId}/${row.storageGeneration}`,
    );
    await f.recover();
  }
  expect(f.sqlite.unitOfWork.stores.uploads.read(transferId)).toMatchObject({
    phase: "open",
    missingCount: 0,
  });
  expect(await f.uploads.seal(author, transferId)).toMatchObject({ phase: "sealed" });
  expect(f.usage()).toBe(4 * 64);
});

it("drains 101 pending writes in index order across two scheduled passes", async () => {
  const f = await fixture();
  const ids = Array.from({ length: 101 }, (_, i) => testId("pending-" + i)).sort();
  const plan = uploadPlan("backlog", "block", ids.length);
  const { transferId } = plan;
  await f.uploads.begin(author, plan);
  await f.uploads.declare(author, {
    transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: ids.map((id) => block(id)),
  });
  f.blobStorage.putCiphertext.mockRejectedValue(new Error("connection lost"));
  for (const id of ids.toReversed()) {
    const input = { ...objectRequest(plan, block(id)), checksum: f.checksum };
    await expect(f.uploads.put(author, input, body())).resolves.toMatchObject({
      objectState: "writing",
      changed: false,
    });
  }
  const { objects, uploads } = f.sqlite.unitOfWork.stores;
  f.blobStorage.download.mockImplementation(async () => body());
  const due = objects.nextWriteAt()!;
  expect(f.alarm.getAlarm()).toBe(due);
  await f.recover();
  expect(f.blobStorage.download.mock.calls.map(([key]) => key.split("/").at(-2))).toEqual(
    ids.slice(0, 100),
  );
  expect(uploads.read(transferId)?.missingCount).toBe(2);
  expect(f.alarm.getAlarm()).toBe(due + 1_000);
  f.clock.advanceTo(f.alarm.getAlarm()!);
  await f.engine.maintenance.run();
  expect(f.blobStorage.download).toHaveBeenCalledTimes(101);
  expect(uploads.read(transferId)?.missingCount).toBe(1);
  expect(objects.nextWriteAt()).toBeNull();
  expect(f.usage()).toBe(103 * 64);
});

it("keeps a concurrently pinned write scheduled when a probe finishes", async () => {
  const f = await fixture();
  const next = { ...uploadPlan("concurrent"), checksum: f.checksum };
  await f.uploads.begin(author, next);
  f.blobStorage.putCiphertext.mockRejectedValue(new Error("ambiguous"));
  await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<ReadableStream<Uint8Array>>();
  f.blobStorage.download.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const probe = f.recover();
  await started.promise;
  const input = { ...objectRequest(next), checksum: f.checksum };
  await expect(f.uploads.put(author, input, body())).resolves.toMatchObject({
    objectState: "writing",
    changed: false,
  });
  finish.resolve(body());
  await probe;
  expect(f.transfer()?.phase).toBe("sealed");
  const at = f.sqlite.unitOfWork.stores.objects.read(input.blobId)!.ioUntil;
  expect(at).toBeGreaterThan(f.clock.now());
  expect(f.alarm.getAlarm()).toBe(at);
});

it("waits for the pause to clear before confirming a completed PUT", async () => {
  const f = await fixture();
  f.blobStorage.putCiphertext.mockImplementationOnce(async () => {
    f.sqlite.cursorStore.pauseSync(f.clock.now(), "hold");
    return "stored";
  });
  await expect(f.put()).rejects.toMatchObject({ code: "sync_paused" });
  expect(f.transfer()?.phase).toBe("open");
  f.blobStorage.download.mockImplementation(async () => body());
  await f.recover();
  expect(f.row().state).toBe("staged");
  f.sqlite.cursorStore.clearSyncPause();
  await f.recover();
  expect(f.transfer()?.phase).toBe("sealed");
  expect(f.usage()).toBe(64);
});

it("revalidates a short-lived session after the backend returns", async () => {
  const f = await fixture();
  f.blobStorage.putCiphertext.mockImplementationOnce(async () => {
    f.clock.advanceTo(200);
    return "stored";
  });
  await expect(f.uploads.put({ ...author, authExpiresAt: 200 }, f.input, body())).rejects.toThrow(
    "invalid_token",
  );
  expect(f.transfer()?.phase).toBe("open");
  expect(f.row().ioUntil).not.toBeNull();
  expect(f.sqlite.cursorStore.currentCursor()).toBe(0);
});

it("accepts one concurrent PUT at both envelope limits, then seals reuse without a second write", async () => {
  for (const sizeBytes of [32, 8 * 1024 * 1024 + 32]) {
    const f = await createGcFixture();
    const data = new Uint8Array(sizeBytes);
    const plan = uploadPlan("bounds");
    plan.root.sizeBytes = sizeBytes;
    plan.checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    const input = { ...objectRequest(plan), checksum: plan.checksum };
    const { uploads } = f.engine;
    await uploads.begin(author, plan);
    const responses = await Promise.all([
      uploads.put(author, input, body(data)),
      uploads.put(author, input, body(data)),
    ]);
    expect(responses.filter((r) => r.changed)).toHaveLength(1);
    await uploads.cancel(author, plan.transferId);
    const reuse = { ...uploadPlan("reuse"), reuseRoot: true, root: plan.root, checksum: undefined };
    expect(await uploads.begin(author, reuse)).toMatchObject({ phase: "sealed" });
    expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(1);
    expect(f.usage()).toBe(sizeBytes);
  }
});

it("keeps a child checksum pinned through a definitive storage rejection and retry", async () => {
  const f = await fixture();
  const plan = uploadPlan("rejected", "block", 1);
  const child = block(testId("rejected-block"));
  await f.uploads.begin(author, plan);
  await f.uploads.declare(author, {
    transferId: plan.transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [child],
  });
  const input = { ...objectRequest(plan, child), checksum: f.checksum };
  f.blobStorage.putCiphertext.mockResolvedValueOnce("absent");
  await expect(f.uploads.put(author, input, body())).rejects.toThrow("object_write_failed");
  const row = f.sqlite.unitOfWork.stores.objects.read(input.blobId)!;
  expect(row.ioUntil).toBeNull();
  expect(new Uint8Array(row.cipherSha256!)).toEqual(f.checksum);
  const changed = objectRequest(plan, child);
  await expect(f.uploads.put(author, changed, body(new Uint8Array(64)))).rejects.toThrow(
    "checksum_mismatch",
  );
  expect(await f.uploads.put(author, input, body())).toMatchObject({
    objectState: "live",
    missingCount: 1,
  });
  expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(2);
  const [first, second] = f.blobStorage.putCiphertext.mock.calls;
  expect(second[0]).toBe(first[0]);
  expect(f.usage()).toBe(192);
});

it("applies no delayed recovery evidence to a replacement with the same client IDs", async () => {
  const f = await fixture();
  f.blobStorage.putCiphertext.mockRejectedValue(new Error("ack lost"));
  await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
  const { unitOfWork } = f.sqlite;
  const [old] = unitOfWork.stores.objects.dueWrites(f.row().ioUntil!, 1);
  await f.uploads.cancel(author, f.plan.transferId);
  f.blobStorage.download.mockResolvedValueOnce(body());
  await f.recover();
  await f.engine.blobs.runGc();
  await f.uploads.begin(author, f.plan);
  await expect(f.put()).resolves.toMatchObject({ objectState: "writing", changed: false });
  const current = f.row();
  expect(current.storageGeneration).not.toBe(old.generation);
  const stale = { ...old, ioUntil: current.ioUntil! };
  for (const result of ["stored", "absent", "unknown", "mismatch"] as const) {
    expect(unitOfWork.run((stores) => settleWrite(stores, stale, result, f.clock.now()))).toBe(
      "stale",
    );
  }
  expect(f.row()).toEqual(current);
  expect(f.transfer()?.missingCount).toBe(1);
  expect(f.usage()).toBe(64);
});
