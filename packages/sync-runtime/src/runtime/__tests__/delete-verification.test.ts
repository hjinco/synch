import { expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { createReconcileService, localFile, scanFiles } from "../../local/reconcile/__tests__/helpers";
import { withSyncState, syncStateCoordinator } from "../../state/concurrency/coordinator";
import { SyncStateChangedError } from "../../errors";
import { createPushService, createPushSession } from "./helpers";

it("defers only the delete whose folder becomes excluded during verification", async ({ store }) => {
  const path = "private/photo.jpg";
  for (const [id, name] of [["photo", path], ["other", "other.jpg"]] as const) {
    await store.upsertEntry(syncedEntry({ ...testFile(id, name), revision: 2, hash: "old" }));
  }
  await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
  let excluded = false;
  const lookupFile = vi.fn(async () => null).mockImplementationOnce(async () => {
    excluded = true;
    return null;
  });
  const push = createPushService(store, {
    isExcludedAlias: async name => excluded && name === path,
    deleteVerification: {
      lookupFile,
      reconcile: async () => { throw new Error("unexpected rescan"); },
    },
  });
  const committed: string[] = [];
  const session = createPushSession(async mutation => {
    committed.push(mutation.entryId);
    return { cursor: committed.length, entryId: mutation.entryId, revision: 3 };
  });
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 1, hasMore: false });
  expect(committed).toEqual(["entry-other"]);
  expect(await store.getDirtyEntryMutation("entry-photo")).toMatchObject({ op: "delete" });
  excluded = false;
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 1 });
  expect(committed).toEqual(["entry-other", "entry-photo"]);
});

it("holds an upsert if its folder becomes excluded while staging the blob", async ({ store }) => {
  const bytes = encodeUtf8("photo");
  const path = "private/photo.jpg";
  await createReconcileService(store, { scanner: scanFiles(localFile(path, bytes)) }).reconcileOnce();
  let excluded = false;
  const push = createPushService(store, {
    isExcludedAlias: async () => excluded,
    fileReader: { readBytes: async () => bytes },
    blobClient: { uploadBlob: async () => { excluded = true; } },
  });
  const session = createPushSession(async () => { throw new Error("unexpected commit"); });
  const commit = vi.spyOn(session, "commitMutations");
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesCreatedOrUpdated: 0, hasMore: false });
  expect(commit).not.toHaveBeenCalled();
  expect(await store.listDirtyEntries()).toMatchObject([{ op: "upsert" }]);
});

it("rechecks a queued deletion and restores an unlisted file without dropping other deletes", async ({ store }) => {
  const path = "Attachments/restored.jpg";
  const bytes = encodeUtf8("restored");
  let restored = false;
  const lookupFile = async (name: string) => restored && name === path ? localFile(path, bytes) : null;
  const scan = createReconcileService(store, { scanner: { ...scanFiles(), lookupFile } });
  for (const [id, name] of [["restored", path], ["gone", "gone.jpg"]] as const) {
    await store.upsertEntry(syncedEntry({ ...testFile(id, name), revision: 2, hash: "old" }));
  }
  expect((await scan.reconcileOnce()).filesQueuedForDelete).toBe(2);

  const committed: string[] = [];
  const session = createPushSession(async mutation => {
    committed.push(mutation.entryId);
    return { cursor: committed.length, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
  });
  const push = createPushService(store, {
    onFileSyncStarted: () => { restored = true; },
    deleteVerification: {
      lookupFile,
      reconcile: () => scan.reconcileOnce(),
    },
    fileReader: { readBytes: async () => bytes },
    blobClient: { uploadBlob: async () => {} },
  });
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 1, hasMore: true });
  expect(committed).toEqual(["entry-gone"]);
  expect(await store.getDirtyEntryMutation("entry-restored")).toMatchObject({
    op: "upsert", baseRevision: 2, hash: await hashBytes(bytes),
  });
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 0, filesCreatedOrUpdated: 1, hasMore: false });
  expect(committed).toEqual(["entry-gone", "entry-restored"]);
});

it("leaves the delete pending when verification fails and retries after storage recovers", async ({ store }) => {
  await store.upsertEntry(syncedEntry({ ...testFile("photo", "photo.jpg"), revision: 2, hash: "old" }));
  const scan = createReconcileService(store, { scanner: scanFiles() });
  await scan.reconcileOnce();
  const commit = vi.fn(async () => ({ cursor: 1, entryId: "entry-photo", revision: 3 }));
  const session = createPushSession(commit);
  const lookupFile = vi.fn(async () => null).mockRejectedValueOnce(new Error("storage unavailable"));
  const push = createPushService(store, { deleteVerification: { lookupFile, reconcile: () => scan.reconcileOnce() } });
  await expect(push.pushPendingMutations(session)).rejects.toThrow("storage unavailable");
  expect(commit).not.toHaveBeenCalled();
  expect(await store.getDirtyEntryMutation("entry-photo")).toMatchObject({ op: "delete" });
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 1 });
  expect(commit).toHaveBeenCalledTimes(1);
});

it("never commits a delete superseded during verification, even in a delete-only batch", async ({ store }) => {
  await store.upsertEntry(syncedEntry({ ...testFile("photo", "photo.jpg"), revision: 2, hash: "old" }));
  await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
  const commit = vi.fn(async () => { throw new Error("unexpected commit"); });
  const session = createPushSession(commit);
  const batch = vi.spyOn(session, "commitMutations");
  const push = createPushService(store, {
    deleteVerification: {
      lookupFile: async () => { await store.markEntryClean("entry-photo"); return null; },
      reconcile: async () => {},
    },
  });
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 0 });
  expect(batch).not.toHaveBeenCalled();
});

it.for(["reused.jpg", "Reused.jpg"])("allows deleting the old entry when a different tracked file owns %s", async (replacement, { store }) => {
  const path = "reused.jpg";
  await store.upsertEntry(syncedEntry({ ...testFile("old", path), revision: 2, hash: "old" }));
  await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
  await store.upsertEntry(syncedEntry({ ...testFile("replacement", replacement), revision: 1, hash: "replacement" }));
  const commit = vi.fn(async () => ({ cursor: 1, entryId: "entry-old", revision: 3 }));
  const push = createPushService(store, {
    fileReader: {
      readBytes: async () => encodeUtf8("replacement"),
      areSameFilePaths: async (a, b) => a.toLowerCase() === b.toLowerCase(),
    },
    deleteVerification: {
      lookupFile: async () => localFile(path, encodeUtf8("replacement")),
      reconcile: async () => { throw new Error("unexpected rescan"); },
    },
  });
  expect(await push.pushPendingMutations(createPushSession(commit))).toMatchObject({ filesDeleted: 1 });
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ op: "delete", entryId: "entry-old" }));
  expect(await store.getLocalStateByPath(replacement)).toMatchObject({ entryId: "entry-replacement" });
});

it("protects a restored file when a differently capitalized path belongs to a separate file", async ({ store }) => {
  const path = "photo.jpg";
  const other = "Photo.jpg";
  const bytes = encodeUtf8("restored");
  await store.upsertEntry(syncedEntry({ ...testFile("old", path), revision: 2, hash: "old" }));
  await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
  await store.upsertEntry(syncedEntry({ ...testFile("other", other), revision: 1, hash: await hashBytes(bytes) }));
  const lookupFile = async (name: string) => localFile(name, bytes);
  const areSameFilePaths = async () => false;
  const scan = createReconcileService(store, {
    scanner: { ...scanFiles(localFile(other, bytes)), lookupFile, areSameFilePaths },
  });
  const push = createPushService(store, {
    fileReader: { readBytes: async () => bytes, areSameFilePaths },
    deleteVerification: { lookupFile, reconcile: () => scan.reconcileOnce() },
  });
  const session = createPushSession(async () => { throw new Error("unexpected commit"); });
  expect(await push.pushPendingMutations(session)).toMatchObject({ filesDeleted: 0, hasMore: true });
  expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "entry-old", op: "upsert" }]);
  expect(await store.getLocalStateByPath(other)).toMatchObject({ entryId: "entry-other" });
});

it("invalidates an earlier delete if its path changes while checking the rest of the batch", async ({ store }) => {
  for (const id of ["one", "two"]) {
    await store.upsertEntry(syncedEntry({ ...testFile(id), revision: 2, hash: "old" }));
  }
  await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
  let first: string | undefined;
  const push = createPushService(store, {
    deleteVerification: {
      lookupFile: async path => {
        if (first) await withSyncState(store, { paths: [first] }, async () => {});
        else first = path;
        return null;
      },
      reconcile: async () => {},
    },
  });
  const session = createPushSession(async () => { throw new Error("unexpected commit"); });
  const batch = vi.spyOn(session, "commitMutations");
  await expect(push.pushPendingMutations(session)).rejects.toBeInstanceOf(SyncStateChangedError);
  expect(batch).not.toHaveBeenCalled();
});

it("keeps the delete watch across the async return from verification to dispatch", async ({ store }) => {
  const file = testFile("deleted");
  await store.upsertEntry(syncedEntry({ ...file, revision: 2, hash: "old" }));
  await createReconcileService(store, { scanner: scanFiles() }).reconcileOnce();
  let verifying = false;
  let change: Promise<void> | undefined;
  const push = createPushService(store, {
    deleteVerification: {
      lookupFile: async () => { verifying = true; return null; },
      reconcile: async () => {},
    },
    isExcludedAlias() {
      if (verifying) {
        // Queue a path writer while the final alias check returns. The
        // coordinator acquires its keys after verification yields to Wasm.
        queueMicrotask(() => {
          change = syncStateCoordinator(store).run(["path:" + file.path], async () => {});
        });
      }
      return false;
    },
  });
  const session = createPushSession(async () => { throw new Error("unexpected commit"); });
  const batch = vi.spyOn(session, "commitMutations");
  await expect(push.pushPendingMutations(session)).rejects.toBeInstanceOf(SyncStateChangedError);
  await change;
  expect(batch).not.toHaveBeenCalled();
});
