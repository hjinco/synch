import { createBytesInFlightBudget } from "../../content/content-runtime";
import { wasmRuntime } from "../../wasm";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { describe, expect, onTestFinished, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { createRecorder, decryptPendingMetadata, putTestBaseBlob } from "./event-helpers";
import { getEntryStateById, getLocalStateByPath } from "../../test-support/entries";

describe("local event synced entries", () => {
  it("returns a failed event read's reservation before processing the next edit", async ({ store }) => {
    const budget = createBytesInFlightBudget(4);
    const runtime = createTestContentRuntime({ byteBudget: budget });
    const recorder = createRecorder(store, { contentRuntime: runtime });
    const stat = { size: 4, mtime: 1 };
    const error = new Error("read failed");
    const failed = recorder.edit("note.md", async () => {
      expect(budget.bytesInFlight).toBe(4);
      throw error;
    }, stat);
    const next = recorder.edit("note.md", encodeUtf8("next"), stat);
    await expect(failed).rejects.toBe(error);
    await expect(next).resolves.toBe(true);
    expect(budget.bytesInFlight).toBe(0);
    expect(budget.pendingReservations).toBe(0);
  });

  it.for([false, true])("keeps the original entry across queued native renames (stale size: %s)", async (edited, { store }) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "synch-rename-"));
    onTestFinished(() => fs.rm(directory, { recursive: true, force: true }));
    const resolve = (name: string) => join(directory, name);
    const runtime = createTestContentRuntime({ nativeFiles: { fs, crypto, resolve }, maxBytesInFlight: 1 });
    const recorder = createRecorder(store, { contentRuntime: runtime });
    const size = wasmRuntime().fileChunkBytes() + 1;
    const bytes = new Uint8Array(size);
    await fs.writeFile(resolve("b.bin"), bytes);
    await store.upsertEntry(syncedEntry({ ...testFile("1", "a.bin"), revision: 2, hash: await hashBytes(bytes) }));
    let path = "b.bin";
    const current = () => ({ path, size, mtime: 1 });
    const read = vi.fn(() => fs.readFile(resolve(path)));
    const held = await runtime.reserve(1);
    const first = recorder.rename("a.bin", path, read, current(), current);
    await fs.rename(resolve(path), resolve("c.bin"));
    path = "c.bin";
    if (edited) await fs.appendFile(resolve(path), "external edit");
    const second = recorder.rename("b.bin", path, read, current(), current);
    held.release();
    await Promise.all([first, second]);
    expect(read).not.toHaveBeenCalled();
    const disk = await fs.stat(resolve(path));
    expect(await getLocalStateByPath(store, path)).toMatchObject({
      entryId: "entry-1", hash: await hashBytes(await fs.readFile(resolve(path))),
      localSize: disk.size, localMtime: Math.floor(disk.mtimeMs),
    });
    expect(await store.getDirtyEntryMutation("entry-1")).toMatchObject({ baseRevision: 2 });
  });

  it("preserves the local file and its queued edit when deletion encryption fails", async ({ store }) => {
    const file = testFile("1", "Folder/file.md");
    await store.upsertEntry(syncedEntry({ ...file, revision: 7, hash: "hash-1" }));
    await queueMutation(store, { ...file, mutationId: "queued", baseRevision: 7, hash: "hash-1" });
    const before = await getEntryStateById(store, file.entryId);
    const recorder = createRecorder(store, { getRemoteVaultKey: () => { throw new Error("vault locked"); } });
    await expect(recorder.delete(file.path)).rejects.toThrow("vault locked");
    expect(await getEntryStateById(store, file.entryId)).toEqual(before);
  });

  it("queues a delete mutation for a previously synced file", async ({ store }) => {
    const recorder = createRecorder(store);

    await store.upsertEntry(syncedEntry({ ...testFile("1", "Folder/file.md"), revision: 7, hash: "hash-1" }));

    await recorder.delete("Folder/file.md");

    expect(await store.getEntryById("entry-1")).toEqual({
      entryId: "entry-1",
      path: null,
      revision: 7,
      blobId: null,
      hash: null,
      deleted: true,
      updatedAt: expect.any(Number),
      localMtime: null,
      localSize: null,
    });

    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      mutationId: expect.any(String),
      entryId: "entry-1",
      op: "delete",
      baseRevision: 7,
      blobId: null,
      hash: null,
      encryptedMetadata: expect.any(String),
      createdAt: expect.any(Number),
    });
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({ path: "Folder/file.md", hash: null });
  });

  it("rejects malformed Unicode before a delete can target the replacement character", async ({ store }) => {
    const path = "Folder/\uFFFD.md";
    const entry = syncedEntry({ ...testFile("safe", path), revision: 7, hash: "original" });
    await store.upsertEntry(entry);
    await expect(createRecorder(store).delete("Folder/\uD800.md")).rejects.toThrow("Invalid Unicode");
    expect(await store.getEntryById(entry.entryId)).toEqual(entry);
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it("does not reuse a locally renamed entry for a new file at the original path", async ({ store }) => {
    const recorder = createRecorder(store);
    const oldPath = "Folder/file.md";
    const nextPath = "Folder/renamed.md";
    const renamedBytes = encodeUtf8("renamed body");
    const renamedHash = await hashBytes(renamedBytes);
    const newBytes = encodeUtf8("new file body");
    const newHash = await hashBytes(newBytes);

    await store.upsertEntry(syncedEntry({ ...testFile("renamed", oldPath), revision: 4, hash: renamedHash }));
    await putTestBaseBlob(store, { blobId: "blob-renamed", hash: renamedHash, bytes: renamedBytes });

    await expect(recorder.rename(oldPath, nextPath, renamedBytes)).resolves.toBe(true);
    await expect(recorder.edit(oldPath, newBytes)).resolves.toBe(true);

    expect(await store.getEntryByPath(nextPath)).toMatchObject({
      entryId: "entry-renamed",
      revision: 4,
      path: nextPath,
      hash: renamedHash,
    });
    const newEntry = await store.getEntryByPath(oldPath);
    expect(newEntry).toMatchObject({
      entryId: expect.any(String),
      revision: 0,
      path: oldPath,
      hash: newHash,
    });
    expect(newEntry?.entryId).not.toBe("entry-renamed");

    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(2);
    await expect(
      decryptPendingMetadata(pending.find((item) => item.entryId === "entry-renamed")),
    ).resolves.toEqual({ path: nextPath, hash: renamedHash });
    await expect(
      decryptPendingMetadata(pending.find((item) => item.entryId === newEntry?.entryId)),
    ).resolves.toEqual({ path: oldPath, hash: newHash });
  });

  it("replaces a pending delete when unchanged content is upserted again", async ({ store }) => {
    const recorder = createRecorder(store);
    const bytes = encodeUtf8("synced body");
    const hash = await hashBytes(bytes);

    await store.upsertEntry(syncedEntry({ ...testFile("1", "Folder/file.md"), revision: 7, hash }));
    await putTestBaseBlob(store, { blobId: "blob-1", hash, bytes });
    await queueMutation(store, {
      mutationId: "mutation-delete",
      entryId: "entry-1",
      op: "delete",
      baseRevision: 7,
      blobId: null,
      hash: null,
      path: "Folder/file.md",
    });

    await expect(recorder.edit("Folder/file.md", bytes)).resolves.toBe(true);

    const pending = await store.getDirtyEntryMutation("entry-1");
    expect(pending).toMatchObject({
      entryId: "entry-1",
      op: "upsert",
      baseRevision: 7,
      blobId: "blob-1",
      hash,
    });
    await expect(decryptPendingMetadata(pending)).resolves.toEqual({ path: "Folder/file.md", hash });
  });

  it("replaces a pending delete for a tombstoned entry when the path is restored", async ({ store }) => {
    const recorder = createRecorder(store);
    const bytes = encodeUtf8("restored body");
    const hash = await hashBytes(bytes);

    await store.upsertEntry(
      syncedEntry({ entryId: "entry-1", path: null, revision: 7, blobId: null, hash: null, deleted: true }),
    );
    await queueMutation(store, {
      mutationId: "mutation-delete",
      entryId: "entry-1",
      op: "delete",
      baseRevision: 7,
      blobId: null,
      hash: null,
      path: "Folder/file.md",
    });

    await expect(
      recorder.edit("Folder/file.md", bytes, { mtime: 10, size: bytes.byteLength }),
    ).resolves.toBe(true);

    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ entryId: "entry-1", op: "upsert", baseRevision: 7, hash });
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({ path: "Folder/file.md", hash });
    expect(await store.getEntryByPath("Folder/file.md")).toMatchObject({
      entryId: "entry-1",
      revision: 7,
      hash,
      deleted: false,
      localMtime: 10,
      localSize: bytes.byteLength,
    });
  });

  it("finds a restored pending delete beyond the first 100 pending mutations", async ({ store }) => {
    const recorder = createRecorder(store);
    const bytes = encodeUtf8("late restore body");
    const hash = await hashBytes(bytes);

    for (let index = 0; index < 100; index += 1) {
      const entryId = `entry-earlier-${index}`;
      await store.upsertEntry(
        syncedEntry({ entryId, path: null, blobId: null, hash: null, deleted: true, updatedAt: index }),
      );
      await queueMutation(store, {
        mutationId: `mutation-earlier-${index}`,
        entryId,
        op: "delete",
        baseRevision: 1,
        blobId: null,
        hash: null,
        createdAt: index,
        path: `Earlier/${index}.md`,
      });
    }

    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-late",
        path: null,
        revision: 7,
        blobId: null,
        hash: null,
        deleted: true,
        updatedAt: 101,
      }),
    );
    await queueMutation(store, {
      mutationId: "mutation-late-delete",
      entryId: "entry-late",
      op: "delete",
      baseRevision: 7,
      blobId: null,
      hash: null,
      createdAt: 101,
      path: "Folder/late.md",
    });

    await expect(recorder.edit("Folder/late.md", bytes)).resolves.toBe(true);

    const pending = await store.getDirtyEntryMutation("entry-late");
    expect(pending).toMatchObject({ entryId: "entry-late", op: "upsert", baseRevision: 7, hash });
    await expect(decryptPendingMetadata(pending)).resolves.toEqual({ path: "Folder/late.md", hash });
    expect(await store.getEntryByPath("Folder/late.md")).toMatchObject({
      entryId: "entry-late",
      revision: 7,
      hash,
      deleted: false,
    });
  });
});
