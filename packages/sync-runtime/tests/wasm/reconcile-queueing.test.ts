import { createDeferred } from "../support/clock/deferred";
import { createTestContentRuntime, holdFileRead } from "../support/fixtures/content-runtime";
import { describe, expect, vi } from "bun:test";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { SyncStateChangedError } from "../../src/errors";
import { getLocalStateByPath } from "../support/entries";
import { decryptPendingMetadata, syncedEntry, testFile } from "../support/fixtures/sync";
import { createTestSyncStore } from "../support/memory/in-memory-sync-store";
import { it } from "../support/memory/store-test";
import { createRecorder } from "./event-helpers";
import { createScan, localFile } from "../support/scenarios/operations";

describe("Reconcile queueing", () => {
  it("marks benchmark phases around reads and the completed commit", async ({ store }) => {
    const marks: string[] = [];
    Object.assign(store, { reconcilePhase: (name: string) => { marks.push(name); } });
    const file = localFile("note.md", encodeUtf8("note"));
    const scan = createScan(store, {
      scanner: { listFiles: async () => [{
        ...file, readBytes: () => { marks.push("read"); return file.readBytes(); },
      }] },
    });
    await scan.reconcileOnce();
    expect(marks).toEqual(["loadEntriesMs", "selectionMs", "hashingMs", "read", "prepareChangesMs", "commitMs", "done"]);
    expect(await store.listDirtyEntries()).toHaveLength(1);
  });

  it("passes only numeric stat fields from a host file to Wasm", async ({ store }) => {
    const file = localFile("Notes/edited.md", encodeUtf8("updated"));
    const hostFile = { ...file, toJSON() { throw new Error("Unexpected file serialization"); } };
    await createRecorder(store).edit(file.path, file.readBytes, hostFile);
    expect(await getLocalStateByPath(store, file.path)).toMatchObject({
      localMtime: file.mtime, localSize: file.size,
    });
  });

  it("rebuilds a stale listing before reading a file that grew in the budget queue", async ({ store }) => {
    const runtime = createTestContentRuntime({ maxBytesInFlight: 1 });
    const release = await holdFileRead(runtime);
    const path = "growing.bin";
    const stale = { ...localFile(path, new Uint8Array(1)), readBytes: vi.fn(async () => new Uint8Array(2)) };
    const fresh = localFile(path, new Uint8Array(2));
    const listed = createDeferred();
    const listFiles = vi.fn(async () => [fresh]).mockImplementationOnce(async () => {
      listed.resolve();
      return [stale];
    });
    const scan = createScan(store, {
      contentRuntime: runtime, scanner: { listFiles, statFile: async () => fresh },
    }).reconcileOnce();
    await listed.promise;
    expect(listFiles).toHaveBeenCalled();
    await release();
    await expect(scan).resolves.toMatchObject({ filesQueuedForUpsert: 1 });
    expect(stale.readBytes).not.toHaveBeenCalled();
    expect(await getLocalStateByPath(store, path)).toMatchObject({ localSize: 2 });
  });

  it("rejects a short read even when the reported metadata stays the same", async ({ store }) => {
    const file = { ...localFile("partial.bin", new Uint8Array(1)), size: 2 };
    const scan = createScan(store, {
      scanner: { listFiles: async () => [file], statFile: async () => file },
    });
    await expect(scan.reconcileOnce()).rejects.toBeInstanceOf(SyncStateChangedError);
    expect(await store.listDirtyEntries()).toEqual([]);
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

  it("delivers each formatted scan deletion once in snapshot order", async ({ store }) => {
    for (const name of ["b", "a"]) {
      await store.upsertEntry(syncedEntry({ ...testFile(name), hash: "old-hash" }));
    }
    const record = vi.fn();
    const recordFormatted = vi.fn();
    const service = createScan(store, {
      diagnostics: { record, recordFormatted },
      scanner: { listFiles: async () => [], lookupFile: async () => null },
    });
    expect((await service.reconcileOnce()).filesQueuedForDelete).toBe(2);
    expect(record).not.toHaveBeenCalled();
    expect(recordFormatted.mock.calls).toEqual(["Folder/a.md", "Folder/b.md"].map(path => [{
      event: "local_file_queued", level: "info", details: { operation: "delete", path, source: "scan" },
    }]));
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
