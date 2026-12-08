import { describe, expect, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { createRecorder } from "./event-helpers";
import {
  createReconcileService,
  decryptPendingMetadata,
  localFile,
  putTestBaseBlob,
  scanFiles,
} from "./reconcile-helpers";
import { getLocalStateById, getLocalStateByPath, getRemoteStateById } from "../../test-support/entries";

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
      await createReconcileService(store, { scanner: scanFiles(file) }).reconcileOnce();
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
    const service = createReconcileService(store, { scanner: scanFiles(file) });

    await expect(service.reconcileOnce()).resolves.toMatchObject({ filesQueuedForUpsert: 1 });
    const pending = await store.listDirtyEntries();
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({
      path: file.path,
      hash: await hashBytes(bytes),
    });
  });

  it("keeps omitted photos out of both delete and rename candidates", async ({ store }) => {
    const bytes = encodeUtf8("photo");
    const hash = await hashBytes(bytes);
    const photos = new Map<string, ReturnType<typeof localFile>>();
    for (let i = 0; i < 8; i++) {
      const path = `Attachments/${i}.jpg`;
      photos.set(path, localFile(path, bytes));
      await store.upsertEntry(syncedEntry({ ...testFile(String(i), path), revision: 2, hash }));
    }
    const service = createReconcileService(store, {
      scanner: {
        ...scanFiles(localFile("copy.jpg", bytes)),
        lookupFile: async path => photos.get(path) ?? null,
      },
    });
    expect(await service.reconcileOnce()).toMatchObject({ filesQueuedForDelete: 0, filesQueuedForUpsert: 1 });
    for (const path of photos.keys()) expect(await getLocalStateByPath(store, path)).toMatchObject({ path, hash });
    expect(await store.listDirtyEntries()).toHaveLength(1);
  });

  it.for(["unchanged", "edited", "pending delete"])("preserves identity across a case-only rename (%s)", async (scenario, { store }) => {
    const bytes = encodeUtf8("photo");
    const hash = await hashBytes(bytes);
    await store.upsertEntry(syncedEntry({ ...testFile("photo", "A.jpg"), revision: 2, hash }));
    if (scenario === "pending delete") {
      await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
    }
    const current = scenario === "unchanged" ? bytes : encodeUtf8("edited");
    const service = createReconcileService(store, {
      scanner: {
        ...scanFiles(localFile("a.jpg", current)),
        lookupFile: async () => localFile("a.jpg", current),
        areSameFilePaths: async () => true,
      },
    });
    expect(await service.reconcileOnce()).toMatchObject({ filesQueuedForUpsert: 1, filesQueuedForDelete: 0 });
    const pending = await store.listDirtyEntries();
    expect(pending).toMatchObject([{ entryId: "entry-photo", op: "upsert", baseRevision: 2 }]);
    expect(await decryptPendingMetadata(pending[0])).toEqual({ path: "a.jpg", hash: await hashBytes(current) });
    expect(await getLocalStateByPath(store, "a.jpg")).toMatchObject({ entryId: "entry-photo" });
    expect(await getLocalStateByPath(store, "A.jpg")).toBeNull();
  });

  it.for(["unchanged", "edited"])("uses the stored spelling when the listing lags a rename (%s)", async (state, { store }) => {
    const original = encodeUtf8("photo");
    const path = "a.jpg";
    const hash = await hashBytes(original);
    await store.upsertEntry(syncedEntry({ ...testFile("photo", path), revision: 2, hash }));
    const current = state === "edited" ? encodeUtf8("edited") : original;
    const service = createReconcileService(store, {
      scanner: {
        ...scanFiles(localFile("A.jpg", original)),
        lookupFile: async () => localFile(path, current),
        areSameFilePaths: async () => true,
      },
    });
    await service.reconcileOnce();
    expect(await getLocalStateById(store, "entry-photo")).toMatchObject({ path, hash: await hashBytes(current) });
    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(state === "edited" ? 1 : 0);
    if (state === "edited") expect(await decryptPendingMetadata(pending[0])).toMatchObject({ path });
  });

  it.for(["tracked", "pending delete", "stale listing"])("keeps an excluded alias safe across rule changes (%s)", async (state, { store }) => {
    const path = "private/photo.jpg";
    await store.upsertEntry(syncedEntry({ ...testFile("photo", path), revision: 2, hash: "old" }));
    if (state !== "tracked") {
      await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
    }
    const file = localFile("Private/photo.jpg", encodeUtf8("excluded"));
    const read = vi.spyOn(file, "readBytes");
    const stale = { ...file, path };
    const service = createReconcileService(store, {
      scanner: { ...scanFiles(...(state === "stale listing" ? [stale] : [])), lookupFile: async () => file },
      shouldSyncPath: name => !name.startsWith("Private/"),
      isDeviceFileExcluded: name => name.startsWith("Private/"),
    });
    await service.reconcileOnce();
    await service.reconcileOnce();
    expect(read).not.toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getRemoteStateById(store, "entry-photo")).toMatchObject({ path, revision: 2 });

    await createReconcileService(store, {
      scanner: { ...scanFiles(file), lookupFile: async () => file },
    }).reconcileOnce();
    const pending = await store.listDirtyEntries();
    expect(pending).toMatchObject([{ entryId: "entry-photo", op: "upsert", baseRevision: 2 }]);
    expect(await decryptPendingMetadata(pending[0])).toMatchObject({ path: file.path });
  });

  it.for(["missing", "present", "pending delete"])("resumes a local deletion after including a folder alias (%s)", async (state, { store }) => {
    const path = "private/photo.jpg";
    const entry = syncedEntry({ ...testFile("photo", path), revision: 2, hash: "old" });
    await store.upsertEntry(entry);
    if (state === "pending delete") {
      await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
    }
    let excluded = true;
    const isExcluded = (name: string) => excluded && name.startsWith("Private/");
    const service = createReconcileService(store, {
      scanner: {
        ...scanFiles(),
        lookupFile: async () => excluded && state === "present"
          ? localFile("Private/photo.jpg", encodeUtf8("photo")) : null,
      },
      shouldSyncPath: name => !isExcluded(name),
      isDeviceFileExcluded: isExcluded,
      isExcludedAlias: async name => excluded && name === path,
    });
    await service.reconcileOnce();
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getLocalStateById(store, entry.entryId)).toMatchObject({ path, deleted: false });
    excluded = false;
    expect((await service.reconcileOnce()).filesQueuedForDelete).toBe(1);
    expect(await store.getDirtyEntryMutation(entry.entryId)).toMatchObject({ op: "delete", baseRevision: 2 });
  });

  it("keeps an omitted replacement's ownership when a pending delete aliases it", async ({ store }) => {
    const bytes = encodeUtf8("replacement");
    await store.upsertEntry(syncedEntry({ ...testFile("old", "photo.jpg"), revision: 2, hash: "old" }));
    await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
    await store.upsertEntry(syncedEntry({
      ...testFile("replacement", "Photo.jpg"), revision: 1, hash: await hashBytes(bytes),
    }));
    await createReconcileService(store, {
      scanner: {
        ...scanFiles(),
        lookupFile: async () => localFile("Photo.jpg", bytes),
        areSameFilePaths: async (a, b) => a.toLowerCase() === b.toLowerCase(),
      },
    }).reconcileOnce();
    expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "entry-old", op: "delete" }]);
    expect(await getLocalStateByPath(store, "Photo.jpg")).toMatchObject({ entryId: "entry-replacement" });
    expect(await getLocalStateByPath(store, "photo.jpg")).toBeNull();
  });

  it("leaves the scan unapplied if storage cannot confirm absence", async ({ store }) => {
    await store.upsertEntry(syncedEntry({ ...testFile("photo"), revision: 2, hash: "old" }));
    const record = vi.fn();
    const service = createReconcileService(store, {
      diagnostics: { record },
      scanner: { ...scanFiles(), lookupFile: async () => { throw new Error("storage unavailable"); } },
    });
    await expect(service.reconcileOnce()).rejects.toThrow("storage unavailable");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it("queues new files and server-backed deletes from a local snapshot", async ({ store }) => {
    await store.upsertEntry(
      syncedEntry({ ...testFile("deleted"), revision: 2, blobId: "blob-old", hash: "old-hash" }),
    );

    const record = vi.fn();
    const service = createReconcileService(store, {
      diagnostics: { record },
      scanner: { ...scanFiles(localFile("Folder/new.md", encodeUtf8("new body"))), lookupFile: async () => null },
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

  it("reuses the same entry id when a file was renamed with identical content", async ({ store }) => {
    const hash = await hashBytes(encodeUtf8("same body"));
    await store.upsertEntry(syncedEntry({ ...testFile("rename", "Old/name.md"), revision: 4, hash }));
    await putTestBaseBlob(store, { blobId: "blob-rename", hash, bytes: encodeUtf8("same body") });

    const service = createReconcileService(store, {
      scanner: scanFiles(localFile("New/name.md", encodeUtf8("same body"))),
    });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 1, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 });
    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      mutationId: expect.any(String),
      entryId: "entry-rename",
      op: "upsert",
      baseRevision: 4,
      blobId: expect.any(String),
      hash,
      encryptedMetadata: expect.any(String),
      createdAt: expect.any(Number),
    });
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({ path: "New/name.md", hash });
  });

  it("does not reconcile a new file onto an entry renamed locally", async ({ store }) => {
    const oldPath = "Old/name.md";
    const nextPath = "New/name.md";
    const renamedBytes = encodeUtf8("renamed body");
    const renamedHash = await hashBytes(renamedBytes);
    const newBytes = encodeUtf8("new body at old path");
    const newHash = await hashBytes(newBytes);
    await store.upsertEntry(syncedEntry({ ...testFile("renamed", oldPath), revision: 4, hash: renamedHash }));
    await putTestBaseBlob(store, { blobId: "blob-renamed", hash: renamedHash, bytes: renamedBytes });
    const recorder = createRecorder(store);
    await recorder.rename(oldPath, nextPath, renamedBytes);

    const service = createReconcileService(store, {
      scanner: scanFiles(localFile(oldPath, newBytes), localFile(nextPath, renamedBytes)),
    });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 2, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 });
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

  it("reuses existing remote blob ids for binary renames", async ({ store }) => {
    const imageBytes = new Uint8Array([9, 8, 7, 6, 5]);
    const imageHash = await hashBytes(imageBytes);
    await store.upsertEntry(
      syncedEntry({ ...testFile("image", "Assets/old.png"), revision: 3, hash: imageHash }),
    );

    const service = createReconcileService(store, {
      scanner: scanFiles(localFile("Assets/new.png", imageBytes)),
    });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 1, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 });
    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      mutationId: expect.any(String),
      entryId: "entry-image",
      op: "upsert",
      baseRevision: 3,
      blobId: "blob-image",
      hash: imageHash,
      encryptedMetadata: expect.any(String),
      createdAt: expect.any(Number),
    });
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({
      path: "Assets/new.png",
      hash: imageHash,
    });
  });

  it("preserves pending upsert mutations for files matching the local snapshot", async ({ store }) => {
    const bytes = encodeUtf8("same body");
    const hash = await hashBytes(bytes);
    await store.upsertEntry(syncedEntry({ ...testFile("synced", "Notes/synced.md"), revision: 7, hash }));
    await queueMutation(store, {
      ...testFile("synced", "Notes/synced.md"),
      mutationId: "mutation-pending",
      baseRevision: 7,
      hash,
      createdAt: 2,
    });

    const service = createReconcileService(store, {
      scanner: scanFiles(localFile("Notes/synced.md", bytes)),
    });

    const result = await service.reconcileOnce();

    expect(result).toEqual({ filesScanned: 1, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 });
    expect(await store.listDirtyEntries()).toHaveLength(1);
    expect(await store.getDirtyEntryMutation("entry-synced")).toMatchObject({
      mutationId: "mutation-pending",
      entryId: "entry-synced",
      op: "upsert",
      baseRevision: 7,
      blobId: "blob-synced",
      hash,
    });
    expect(await store.getEntryByPath("Notes/synced.md")).toMatchObject({
      entryId: "entry-synced",
      revision: 7,
      blobId: "blob-synced",
      hash,
      localMtime: 10,
      localSize: bytes.byteLength,
    });
  });

  it("replaces a pending delete when the file is restored before push", async ({ store }) => {
    const bytes = encodeUtf8("same body");
    const hash = await hashBytes(bytes);
    await store.upsertEntry(
      syncedEntry({
        ...testFile("restored", "Notes/restored.md"),
        revision: 3,
        hash,
        localMtime: 10,
        localSize: bytes.byteLength,
      }),
    );
    await putTestBaseBlob(store, { blobId: "blob-restored", hash, bytes });

    let files = [] as ReturnType<typeof localFile>[];
    const service = createReconcileService(store, {
      scanner: {
        async listFiles() {
          return files;
        },
      },
    });

    await expect(service.reconcileOnce()).resolves.toEqual({
      filesScanned: 0,
      filesQueuedForUpsert: 0,
      filesQueuedForDelete: 1,
    });
    expect(await store.getEntryById("entry-restored")).toMatchObject({
      entryId: "entry-restored",
      path: null,
      revision: 3,
      blobId: null,
      hash: null,
      deleted: true,
      localMtime: null,
      localSize: null,
    });

    files = [localFile("Notes/restored.md", bytes)];

    await expect(service.reconcileOnce()).resolves.toEqual({
      filesScanned: 1,
      filesQueuedForUpsert: 1,
      filesQueuedForDelete: 0,
    });

    const pending = await store.listDirtyEntries();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ entryId: "entry-restored", op: "upsert", baseRevision: 3, hash });
    await expect(decryptPendingMetadata(pending[0])).resolves.toEqual({ path: "Notes/restored.md", hash });
    expect(await store.getEntryByPath("Notes/restored.md")).toMatchObject({
      entryId: "entry-restored",
      revision: 3,
      hash,
      deleted: false,
      localMtime: 10,
      localSize: bytes.byteLength,
    });
  });

  it("reads files concurrently while applying queued mutations in scan order", async ({ store }) => {
    const appliedPaths: Array<string | null> = [];
    const transact = store.transactEntries.bind(store);
    vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
      transact(reads, (rows, hashes) => {
        const writes = decide(rows, hashes);
        appliedPaths.push(...writes?.put.filter(row => row.dirty).map(row => row.localPath) ?? []);
        return writes;
      }));
    const bodies = ["first", "second", "third"].map(encodeUtf8);
    const readsStarted: string[] = [];
    const deferredReads = new Map<string, Deferred<Uint8Array>>();
    const files = bodies.map((bytes, index) => {
      const path = `Notes/file-${index}.md`;
      const deferred = createDeferred<Uint8Array>();
      deferredReads.set(path, deferred);
      return {
        path,
        mtime: 10,
        size: bytes.byteLength,
        async readBytes() {
          readsStarted.push(path);
          return await deferred.promise;
        },
      };
    });

    const service = createReconcileService(store, {
      hashConcurrency: 2,
      scanner: {
        async listFiles() {
          return files;
        },
      },
    });

    const reconcilePromise = service.reconcileOnce();
    await waitFor(() => readsStarted.length === 2);
    expect(readsStarted).toEqual(["Notes/file-0.md", "Notes/file-1.md"]);

    deferredReads.get("Notes/file-1.md")?.resolve(bodies[1]);
    await waitFor(() => readsStarted.length === 3);
    expect(await store.listDirtyEntries()).toEqual([]);

    deferredReads.get("Notes/file-2.md")?.resolve(bodies[2]);
    deferredReads.get("Notes/file-0.md")?.resolve(bodies[0]);

    await expect(reconcilePromise).resolves.toEqual({
      filesScanned: 3,
      filesQueuedForUpsert: 3,
      filesQueuedForDelete: 0,
    });
    expect(appliedPaths).toEqual(["Notes/file-0.md", "Notes/file-1.md", "Notes/file-2.md"]);

    const pending = await store.listDirtyEntries();
    const metadata = await Promise.all(pending.map(decryptPendingMetadata));
    expect([...metadata].sort((left, right) => left.path.localeCompare(right.path))).toEqual([
      { path: "Notes/file-0.md", hash: await hashBytes(bodies[0]) },
      { path: "Notes/file-1.md", hash: await hashBytes(bodies[1]) },
      { path: "Notes/file-2.md", hash: await hashBytes(bodies[2]) },
    ]);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
