import { createTestContentRuntime, holdFileRead } from "../support/fixtures/content-runtime";
import { createDeferred } from "../support/clock/deferred";
import { describe, expect, vi } from "bun:test";
import { it } from "../support/memory/store-test";
import { syncedEntry, testFile } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { testSessionRuntime } from "../support/platform";
import { createRecorder } from "./event-helpers";
import { getLocalStateByPath } from "../support/entries";

describe("local event synced entries", () => {
  it("returns a failed event read's reservation before processing the next edit", async ({
    store,
  }) => {
    const runtime = createTestContentRuntime({ maxBytesInFlight: 4 });
    const recorder = createRecorder(store, { contentRuntime: runtime });
    const stat = { size: 4, mtime: 1 };
    const error = new Error("read failed");
    const failed = recorder.edit(
      "note.md",
      async () => {
        throw error;
      },
      stat,
    );
    const next = recorder.edit("note.md", encodeUtf8("next"), stat);
    await expect(failed).rejects.toBe(error);
    await expect(next).resolves.toBe(true);
  });

  it("reports oversized legacy events separately from bounded reads on the same budget", async ({
    store,
  }) => {
    const contentRuntime = createTestContentRuntime({ maxBytesInFlight: 2 });
    const session = testSessionRuntime({ contentRuntime });
    const read = vi.fn(async () => new Uint8Array(3));
    try {
      session.enableAdmissionMetrics();
      await expect(contentRuntime.hashFile(3, read)).rejects.toThrow("exceeds");
      expect(read).not.toHaveBeenCalled();
      const recorder = createRecorder(store, { contentRuntime });
      await expect(recorder.edit("file.bin", read, { size: 3, mtime: 1 })).resolves.toBe(true);
      expect(read).toHaveBeenCalledOnce();
      await contentRuntime.hashFile(2, async () => new Uint8Array(2));
      expect(session.admissionMetrics()).toMatchObject({
        peakChargedBytes: 3,
        peakLegacyOverageBytes: 1,
        peakExclusiveOverageBytes: 0,
        admissionGrants: 2,
      });
    } finally {
      await session.dispose();
    }
  });

  it("returns a stale reservation and waits for the grown file to fit before reading", async ({
    store,
  }) => {
    const runtime = createTestContentRuntime({ maxBytesInFlight: 2 });
    const release = await holdFileRead(runtime, 2);
    const listed = createDeferred();
    const rechecked = createDeferred();
    let size = 1;
    const stat = {
      mtime: 1,
      get size() {
        if (size === 1) listed.resolve();
        else rechecked.resolve();
        return size;
      },
    };
    let reads = 0;
    const queued = createRecorder(store, { contentRuntime: runtime }).edit(
      "growing.bin",
      async () => {
        reads++;
        return new Uint8Array(2);
      },
      stat,
    );
    await listed.promise;
    // Let the asynchronous deployment lookup finish and the first read queue.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const other = holdFileRead(runtime, 1);
    size = 2;
    await release();
    const releaseOther = await other;
    try {
      await rechecked.promise;
      expect(reads).toBe(0);
    } finally {
      await releaseOther();
    }
    await expect(queued).resolves.toBe(true);
    expect(reads).toBe(1);
  });

  it("discards bytes that outgrow the reservation during a read and hashes only the fresh read", async ({
    store,
  }) => {
    const runtime = createTestContentRuntime({ maxBytesInFlight: 1 });
    const hash = vi.spyOn(runtime, "hashAndReturnBytes");
    const stat = { size: 1, mtime: 1 };
    const fresh = Uint8Array.of(2, 3);
    const readBytes = vi
      .fn(async () => fresh)
      .mockImplementationOnce(async () => {
        stat.size = 2;
        stat.mtime++;
        return Uint8Array.of(1, 2);
      });
    await createRecorder(store, { contentRuntime: runtime }).send({
      operation: "modify",
      path: "growing.bin",
      file: { stat, currentStat: async () => stat, readBytes },
    });
    expect(readBytes).toHaveBeenCalledTimes(2);
    expect(hash).toHaveBeenCalledOnce();
    expect(await getLocalStateByPath(store, "growing.bin")).toMatchObject({
      hash: await hashBytes(fresh),
      localSize: 2,
      localMtime: 2,
    });
  });

  it("keeps the original entry and reads the latest bytes across queued renames", async ({
    store,
  }) => {
    const runtime = createTestContentRuntime({ maxBytesInFlight: 1 });
    const recorder = createRecorder(store, { contentRuntime: runtime });
    let bytes = encodeUtf8("original");
    const stat = { size: bytes.length, mtime: 1 };
    await store.upsertEntry(
      syncedEntry({ ...testFile("1", "a.bin"), revision: 2, hash: await hashBytes(bytes) }),
    );
    const release = await holdFileRead(runtime);
    const first = recorder.rename("a.bin", "b.bin", async () => bytes, stat);
    bytes = encodeUtf8("external edit");
    Object.assign(stat, { size: bytes.length, mtime: 2 });
    const second = recorder.rename("b.bin", "c.bin", async () => bytes, stat);
    await release();
    await Promise.all([first, second]);
    expect(await getLocalStateByPath(store, "c.bin")).toMatchObject({
      entryId: "entry-1",
      hash: await hashBytes(bytes),
      localSize: bytes.length,
      localMtime: 2,
    });
    expect(await store.getDirtyEntryMutation("entry-1")).toMatchObject({ baseRevision: 2 });
  });

  it("rejects malformed Unicode before a delete can target the replacement character", async ({
    store,
  }) => {
    const path = "Folder/\uFFFD.md";
    const entry = syncedEntry({ ...testFile("safe", path), revision: 7, hash: "original" });
    await store.upsertEntry(entry);
    await expect(createRecorder(store).delete("Folder/\uD800.md")).rejects.toThrow(
      "Invalid Unicode",
    );
    expect(await store.getEntryById(entry.entryId)).toEqual(entry);
    expect(await store.listDirtyEntries()).toEqual([]);
  });
});
