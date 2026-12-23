import { expect, it, vi } from "vitest";
import type { BlobObjectRepository } from "../../src/server/engine";
import { SqliteLeaseStore } from "../../src/server/engine/adapters/sqlite/lease-store";
import { download, publish } from "./v3-binary";
import { expectCiphertext, json, mutation, object, plan } from "./v3-client";
import { commit, expectUsage, hello, states, type SyncFixture } from "./v3-socket";

// Hold the acknowledgement after the real storage adapter has finished its PUT.
export function afterBlockPut(storage: BlobObjectRepository, after: () => Promise<void>) {
  const write = Reflect.get(storage, "putCiphertext");
  return vi.spyOn(storage, "putCiphertext").mockImplementationOnce(async function (
    this: BlobObjectRepository,
    ...args
  ) {
    const result = await write.apply(this, args);
    await after();
    return result;
  });
}

export function socketLoadChecks(setup: SyncFixture, storage: BlobObjectRepository) {
  it("rechecks the base revision when a binary PUT finishes after another device commits its HTTP upload", async () => {
    const { owner, peer } = await setup();
    const a = await hello(owner);
    const b = await hello(peer);
    const original = plan();
    expect(await publish(a, original)).toMatchObject({ status: "accepted", cursor: 1 });
    await b.next((m) => m.type === "cursor_advanced" && m.cursor === 1);
    const http = plan(object(), original.entryId, 1);
    const binary = plan(object(), original.entryId, 1);
    await json(owner.begin(http));
    const release = Promise.withResolvers<void>();
    const stored = vi.fn(() => release.promise);
    const writes = afterBlockPut(storage, stored);
    const pending = publish(b, binary);
    try {
      await vi.waitFor(() => expect(stored).toHaveBeenCalledOnce(), { timeout: 4_000 });
      expect(await json(peer.status(binary))).toMatchObject({
        phase: "open",
        root: { state: "writing" },
      });
      expect(await commit(a, mutation(http))).toMatchObject({
        results: [{ status: "accepted", cursor: 2, revision: 2 }],
      });
      expect(await b.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 2 });
    } finally {
      release.resolve();
      writes.mockRestore();
    }
    expect(await pending).toMatchObject({
      status: "rejected",
      code: "stale_revision",
      mutationId: binary.mutationId,
      expectedBaseRevision: 2,
      receivedBaseRevision: 1,
    });
    expect(await states(b)).toMatchObject({
      targetCursor: 2,
      entries: [{ revision: 2, contentRef: mutation(http).contentRef }],
    });
    await expectCiphertext(peer.direct(http.root.blobId, original.entryId, 2), http.root);
    expect((await peer.direct(binary.root.blobId, original.entryId, 2)).status).toBe(409);
    expect((await peer.cancel(binary)).status).toBe(204);
    expect(a.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
  });

  it("shares all 32 file slots across sockets and directions and releases them for retries", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const reader = await hello(peer);
    const saved = plan();
    expect(await publish(writer, saved)).toMatchObject({ status: "accepted", cursor: 1 });

    // Hold only the storage calls. Frames, admission, pins and replies use both real sockets.
    const gate = Promise.withResolvers<void>();
    const read = Reflect.get(storage, "download");
    const reads = vi.spyOn(storage, "download").mockImplementation(async function (
      this: BlobObjectRepository,
      ...args
    ) {
      await gate.promise;
      return read.apply(this, args);
    });
    const writes = afterBlockPut(storage, () => gate.promise);
    const pending = plan();
    const retry = plan();
    const saving = publish(writer, pending);
    const reading = Promise.all(
      Array.from({ length: 31 }, (_, i) => download(i % 2 ? reader : writer, saved)),
    );
    try {
      await vi.waitFor(
        () => {
          expect(reads).toHaveBeenCalledTimes(31);
          expect(writes).toHaveBeenCalledOnce();
        },
        { timeout: 4_000 },
      );
      const busy = { code: "transfer_busy", message: "file transfer failed", retryable: true };
      expect(await publish(reader, retry)).toEqual({ status: "failed", ...busy });
      expect(await download(writer, saved)).toEqual({
        type: "get_object_failed",
        requestId: expect.any(String),
        ...busy,
      });
      expect(await writer.request("heartbeat")).toMatchObject({ type: "heartbeat_ack" });
      expect((await peer.status(retry)).status).toBe(404);
      expect(await states(reader)).toMatchObject({ targetCursor: 1 });
    } finally {
      gate.resolve();
      reads.mockRestore();
      writes.mockRestore();
      await Promise.all([saving, reading]);
    }
    expect(await saving).toMatchObject({ status: "accepted", cursor: 2 });
    for (const frame of await reading)
      expect(frame).toMatchObject({ type: "object_data", bytes: saved.root.bytes });
    expect(await publish(reader, retry)).toMatchObject({ status: "accepted", cursor: 3 });
    expect(await download(writer, retry)).toMatchObject({
      type: "object_data",
      bytes: retry.root.bytes,
    });
    await expectUsage(
      writer,
      3,
      saved.root.sizeBytes + pending.root.sizeBytes + retry.root.sizeBytes,
    );
  });

  it("releases a direct read pin after the client cancels a partial HTTP response", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const file = plan(object("block", 128 * 1024));
    expect(await publish(writer, file)).toMatchObject({ status: "accepted" });
    const cancelled = vi.fn();
    const prefix = file.root.bytes.slice(0, 4096);
    const open = vi.spyOn(storage, "download").mockResolvedValueOnce(
      new ReadableStream({
        start(c) {
          c.enqueue(prefix);
        },
        cancel: cancelled,
      }),
    );
    const release = vi.spyOn(SqliteLeaseStore.prototype, "closePin");
    const get = () => peer.direct(file.root.blobId, file.entryId, 1);
    try {
      const response = await get();
      expect(response.status).toBe(200);
      const body = response.body!.getReader();
      try {
        const { value } = await body.read();
        expect(value?.length).toBeGreaterThan(0);
        expect(value).toEqual(prefix.subarray(0, value?.length));
        expect(release).not.toHaveBeenCalled();
      } finally {
        await body.cancel();
      }
      await vi.waitFor(
        () => {
          expect(cancelled).toHaveBeenCalledOnce();
          expect(release).toHaveBeenCalledExactlyOnceWith(
            expect.any(String),
            expect.any(Number),
            "read",
          );
          expect(release).toHaveReturnedWith(file.root.blobId);
        },
        { timeout: 4_000 },
      );
    } finally {
      open.mockRestore();
      release.mockRestore();
    }
    await expectCiphertext(get(), file.root);
  });
}
