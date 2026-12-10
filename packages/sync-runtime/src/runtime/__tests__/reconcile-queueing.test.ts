import { describe, expect, vi } from "vitest";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncStateChangedError } from "../../errors";
import { getLocalStateByPath } from "../../test-support/entries";
import { decryptPendingMetadata, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { createRecorder } from "./event-helpers";
import { createScan, localFile } from "./helpers";

describe("Reconcile queueing", () => {
  it("passes only numeric stat fields from a host file to Wasm", async ({ store }) => {
    const file = localFile("Notes/edited.md", encodeUtf8("updated"));
    const hostFile = { ...file, toJSON() { throw new Error("Unexpected file serialization"); } };
    await createRecorder(store).edit(file.path, file.readBytes, hostFile);
    expect(await getLocalStateByPath(store, file.path)).toMatchObject({
      localMtime: file.mtime, localSize: file.size,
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

  it("reports mixed scan counts and the deleted path to host diagnostics", async ({ store }) => {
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
