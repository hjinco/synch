import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author } from "../../../../../test/helpers/vault-engine";
import { decodeBatch, ref } from "../../../../../test/helpers/v3-batch-checks";
import { id, json, plan } from "../../../../../test/helpers/v3-client";
import { barrier, routeFixture } from "../../../../../test/helpers/v3-route";
import { transfers } from "../../../db/do";

afterEach(closeAllTestSqliteCoordinators);

async function fixture(count = 2) {
  const runtime = createTestRuntime();
  const f = await routeFixture({ runtime });
  const files = Array.from({ length: count }, () => plan());
  for (const file of files) await f.client.submit(file);
  const refs = files.map((item) => ref(item));
  const pins = () =>
    f.sqlite.handle.db
      .select()
      .from(transfers)
      .all()
      .filter((t) => t.direction === "read" && t.phase === "open");
  const download = f.blobStorage.download;
  const uploaded = new Map(
    f.blobStorage.putCiphertext.mock.calls.map(([key, bytes]) => [key, bytes]),
  );
  download.mockImplementation(async (key) => {
    const bytes = uploaded.get(key);
    return bytes ? new Response(bytes).body : null;
  });
  return { ...f, files, refs, pins, runtime, download };
}

it("rejects malformed, oversized or ambiguous lists before reading storage", async () => {
  const { client, refs, pins, download } = await fixture();
  const send = (items: unknown[]) => client.send("roots/batch", "POST", JSON.stringify({ items }));
  for (const bad of [
    [],
    refs.slice(1),
    [refs[0], { ...refs[1], readId: id() }],
    [refs[0], { ...refs[1], revision: 0 }],
  ]) {
    expect((await send(bad)).status).toBe(400);
  }
  for (const items of [Array(257).fill(refs[0]), Array(10000).fill(0)]) {
    expect(await json(send(items), 413)).toMatchObject({ error: "batch_too_large" });
  }
  expect(download).not.toHaveBeenCalled();
  expect(pins()).toEqual([]);
});

it("sends ready siblings ahead of a stalled read and cancels without opening the rest", async () => {
  const { client, refs, pins, download } = await fixture(20);
  const cancelled = vi.fn();
  download.mockImplementation(async () => new ReadableStream({ cancel: cancelled }));
  download
    .mockImplementationOnce(async () => new ReadableStream({ cancel: cancelled }))
    .mockImplementationOnce(async () => new Response(new Uint8Array(48)).body);
  const reader = (await client.getBatch(refs)).body!.getReader();
  expect((await reader.read()).value).toEqual(Buffer.from([83, 71, 66, 49, 0, 20]));
  expect(download).not.toHaveBeenCalled();
  const first = await reader.read();
  expect(Buffer.from(first.value!).readUInt16BE(0)).toBe(1);
  expect(download).toHaveBeenCalledTimes(8);
  await reader.cancel();
  await vi.waitFor(() => expect(pins()).toEqual([]));
  expect(cancelled).toHaveBeenCalledTimes(7);
  expect(download).toHaveBeenCalledTimes(8);
});

it("keeps late storage opens pinned without admitting more after every slot times out", async () => {
  const { client, refs, pins, runtime, download } = await fixture(12);
  const gate = barrier();
  const cancelled = vi.fn();
  download.mockImplementation(async () => {
    await gate.wait();
    return new ReadableStream({ cancel: cancelled });
  });
  const result = decodeBatch(await client.getBatch(refs));
  try {
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(8));
    runtime.advanceTo(10100);
    expect(await result).toEqual([
      ...Array(8).fill("storage_timeout"),
      ...Array(4).fill("not_attempted"),
    ]);
    expect(pins()).toHaveLength(8);
    expect(download).toHaveBeenCalledTimes(8);
  } finally {
    gate.resume();
  }
  await vi.waitFor(() => expect(pins()).toEqual([]));
  expect(cancelled).toHaveBeenCalledTimes(8);
});

it("withholds already prepared frames once vault access is paused", async () => {
  const { client, refs, pins, engine, download } = await fixture();
  const reader = (await client.getBatch(refs)).body!.getReader();
  await reader.read();
  await reader.read();
  await vi.waitFor(() => {
    expect(download).toHaveBeenCalledTimes(2);
    expect(pins()).toEqual([]);
  });
  engine.vault.setSyncPause(author.vaultId, "incident: pause during download");
  await expect(reader.read()).rejects.toMatchObject({ code: "sync_paused" });
});

it("isolates missing objects, interrupted reads and length errors without leaking any prefix", async () => {
  const { client, refs, pins, download, files } = await fixture(5);
  download
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("private storage key"))
    .mockResolvedValueOnce(new Response(new Uint8Array(47)).body)
    .mockResolvedValueOnce(new Response(new Uint8Array(49)).body);
  expect(await decodeBatch(await client.getBatch(refs))).toEqual([
    "object_not_found",
    "object_read_failed",
    "size_mismatch",
    "size_mismatch",
    Buffer.from(files[4].root.bytes),
  ]);
  await vi.waitFor(() => expect(pins()).toEqual([]));
});

it("finishes the response even while a failed open waits on lease cleanup", async () => {
  const { client, refs, pins, scheduler, download } = await fixture();
  const gate = barrier();
  download.mockImplementationOnce(async () => {
    vi.spyOn(scheduler, "ensureArmed").mockImplementationOnce(gate.wait);
    return null;
  });
  vi.useFakeTimers();
  try {
    const response = decodeBatch(await client.getBatch(refs));
    await gate.started;
    await vi.advanceTimersByTimeAsync(30_001);
    const [first, second] = await response;
    expect(first).toBe("storage_timeout");
    expect(Buffer.isBuffer(second)).toBe(true);
  } finally {
    gate.resume();
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(pins()).toEqual([]));
});
