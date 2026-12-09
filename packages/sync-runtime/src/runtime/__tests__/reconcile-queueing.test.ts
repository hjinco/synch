import { describe, expect, vi } from "vitest";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncStateChangedError } from "../../errors";
import { getLocalStateById } from "../../test-support/entries";
import { decryptPendingMetadata, putTestBaseBlob, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { createRecorder } from "./event-helpers";
import { createScan, localFile } from "./helpers";

describe("Reconcile queueing", () => {
  it.for(["event", "scan"] as const)("queues the same edited file state via %s", async (source, { store }) => {
    const path = "Notes/edited.md";
    const original = encodeUtf8("original");
    const baseHash = await hashBytes(original);
    const entry = syncedEntry({ ...testFile("edited", path), revision: 7, hash: baseHash });
    await store.upsertEntry(entry);
    await putTestBaseBlob(store, { blobId: "blob-edited", hash: baseHash, bytes: original });

    const bytes = encodeUtf8("updated");
    const hash = await hashBytes(bytes);
    const file = localFile(path, bytes);
    if (source === "event") {
      // A host can pass a file object as the stat. Only its numeric fields belong in Wasm.
      const hostFile = { ...file, toJSON() { throw new Error("Unexpected file serialization"); } };
      await createRecorder(store).edit(path, file.readBytes, hostFile);
    } else {
      await createScan(store, { scanner: { listFiles: async () => [file] } }).reconcileOnce();
    }

    const dirty = await store.getDirtyEntryMutation(entry.entryId);
    expect(dirty).toMatchObject({ entryId: entry.entryId, op: "upsert", baseRevision: 7, baseHash, hash });
    await expect(decryptPendingMetadata(dirty)).resolves.toEqual({ path, hash });
    expect(await getLocalStateById(store, entry.entryId)).toMatchObject({
      path, hash, blobId: dirty?.blobId, localMtime: file.mtime, localSize: file.size,
    });
  });

  it("preserves the file receiver when reading bytes for hashing", async ({ store }) => {
    const bytes = encodeUtf8("body from a stateful file adapter");
    const file = {
      path: "Notes/stateful.md",
      mtime: 10,
      size: bytes.byteLength,
      bytes,
      async readBytes() {
        return this.bytes;
      },
    };
    const service = createScan(store, { scanner: { listFiles: async () => [file] } });

    await expect(service.reconcileOnce()).resolves.toMatchObject({ filesQueuedForUpsert: 1 });
    const pending = await store.listDirtyEntries();
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({
      path: file.path,
      hash: await hashBytes(bytes),
    });
  });

  it("queues new files and server-backed deletes from a local snapshot", async ({ store }) => {
    await store.upsertEntry(
      syncedEntry({ ...testFile("deleted"), revision: 2, blobId: "blob-old", hash: "old-hash" }),
    );

    const record = vi.fn();
    const service = createScan(store, {
      diagnostics: { record },
      scanner: { listFiles: async () => [localFile("Folder/new.md", encodeUtf8("new body"))], lookupFile: async () => null },
    });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 1, filesQueuedForUpsert: 1, filesQueuedForDelete: 1 });
    expect(record).toHaveBeenCalledWith({
      type: "local_file_queued", operation: "delete", path: "Folder/deleted.md", source: "scan",
    });

    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(2);
    expect(pending.map((item) => item.op).sort()).toEqual(["delete", "upsert"]);
    const upsertMutation = pending.find((item) => item.op === "upsert");
    await expect(decryptPendingMetadata(upsertMutation)).resolves.toEqual({
      path: "Folder/new.md",
      hash: await hashBytes(encodeUtf8("new body")),
    });
    expect(upsertMutation?.blobId).toEqual(expect.any(String));
    expect(upsertMutation?.hash).toBe(await hashBytes(encodeUtf8("new body")));
    const deleteMutation = pending.find((item) => item.op === "delete");
    await expect(decryptPendingMetadata(deleteMutation)).resolves.toEqual({
      path: "Folder/deleted.md",
      hash: null,
    });
    expect(await store.getEntryById("entry-deleted")).toEqual({
      entryId: "entry-deleted",
      path: null,
      revision: 2,
      blobId: null,
      hash: null,
      deleted: true,
      updatedAt: expect.any(Number),
      localMtime: null,
      localSize: null,
    });
  });

  it("checks the spelling returned by storage before reading an excluded file", async ({ store }) => {
    const path = "private/photo.jpg";
    await store.upsertEntry(syncedEntry({ ...testFile("photo", path), revision: 2, hash: "old" }));
    const file = localFile("Private/photo.jpg", encodeUtf8("excluded"));
    const read = vi.spyOn(file, "readBytes");
    await createScan(store, {
      scanner: { listFiles: async () => [{ ...file, path }], lookupFile: async () => file },
      fileRules: { excludedFolders: ["Private"] },
    }).reconcileOnce();
    expect(read).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it.for(["same", "distinct"])("shares scan invalidation by store object identity (%s)", async (kind, { store, onTestFinished }) => {
    const writer = kind === "same" ? store : createTestSyncStore(await store.readLocalVaultId());
    if (writer !== store) onTestFinished(() => writer.close());
    const file = localFile("note.md", new Uint8Array([1]));
    const listFiles = vi.fn(async () => [file]);
    listFiles.mockImplementationOnce(async () => {
      await createRecorder(writer).delete(file.path);
      return [file];
    });
    await createScan(store, { scanner: { listFiles } }).reconcileOnce();
    expect(listFiles).toHaveBeenCalledTimes(writer === store ? 2 : 1);
    expect(await store.listDirtyEntries()).toHaveLength(1);
  });

  it("propagates the original write error without replay and releases the Rust lock", async ({ store }) => {
    const file = localFile("note.md", new Uint8Array([1]));
    const failure = new SyncStateChangedError();
    const apply = vi.spyOn(store, "transactEntries").mockRejectedValueOnce(failure);
    const scan = createScan(store, { scanner: { listFiles: async () => [file] } });
    await expect(scan.reconcileOnce()).rejects.toBe(failure);
    expect(apply).toHaveBeenCalledTimes(1);
    await createRecorder(store).delete(file.path);
  });
});
