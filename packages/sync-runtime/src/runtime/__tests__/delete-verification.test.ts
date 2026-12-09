import { expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { observePath } from "./event-helpers";
import { SyncStateChangedError } from "../../errors";
import { createPushService, createPushSession, createScan, localFile } from "./helpers";
import { getLocalStateByPath } from "../../test-support/entries";

it("defers only the delete whose folder becomes excluded during verification", async ({ store }) => {
  const path = "private/photo.jpg";
  for (const [id, name] of [["photo", path], ["other", "other.jpg"]] as const) {
    await store.upsertEntry(syncedEntry({ ...testFile(id, name), revision: 2, hash: "old" }));
  }
  await createScan(store).reconcileOnce();
  let excluded = false;
  const lookupFile = vi.fn(async () => null).mockImplementationOnce(async () => {
    excluded = true;
    return null;
  });
  const push = createPushService(store, {
    fileRules: { excludedFolders: ["Private"] },
    resolvePath: async name => excluded && name === path ? "Private/photo.jpg" : name,
    lookupFile,
  });
  const committed: string[] = [];
  const session = createPushSession(async mutation => {
    committed.push(mutation.entryId);
    return { cursor: committed.length, entryId: mutation.entryId, revision: 3 };
  });
  await push.pushNow(session);
  expect(committed).toEqual(["entry-other"]);
  expect(await store.getDirtyEntryMutation("entry-photo")).toMatchObject({ op: "delete" });
  excluded = false;
  await push.pushNow(session);
  expect(committed).toEqual(["entry-other", "entry-photo"]);
});

it("holds an upsert if its folder becomes excluded while staging the blob", async ({ store }) => {
  const bytes = encodeUtf8("photo");
  const path = "private/photo.jpg";
  await createScan(store, { scanner: { listFiles: async () => [localFile(path, bytes)] } }).reconcileOnce();
  let excluded = false;
  const push = createPushService(store, {
    fileRules: { excludedFolders: ["Private"] },
    resolvePath: async name => excluded && name === path ? "Private/photo.jpg" : name,
    fileReader: { readBytes: async () => bytes },
    blobClient: { uploadBlob: async () => { excluded = true; } },
  });
  const session = createPushSession(async () => { throw new Error("unexpected commit"); });
  const commit = vi.spyOn(session, "commitMutations");
  await push.pushNow(session);
  expect(commit).not.toHaveBeenCalled();
  expect(await store.listDirtyEntries()).toMatchObject([{ op: "upsert" }]);
});

it("rechecks a queued deletion and restores an unlisted file without dropping other deletes", async ({ store }) => {
  const path = "Attachments/restored.jpg";
  const bytes = encodeUtf8("restored");
  let restored = false;
  const lookupFile = async (name: string) => restored && name === path ? localFile(path, bytes) : null;
  const scan = createScan(store, { scanner: { listFiles: async () => [], lookupFile } });
  for (const [id, name] of [["restored", path], ["gone", "gone.jpg"]] as const) {
    await store.upsertEntry(syncedEntry({ ...testFile(id, name), revision: 2, hash: "old" }));
  }
  expect((await scan.reconcileOnce()).filesQueuedForDelete).toBe(2);

  const committed: string[] = [];
  const session = createPushSession(async mutation => {
    committed.push(mutation.entryId);
    if (mutation.entryId === "entry-restored") {
      expect(mutation).toMatchObject({ op: "upsert", baseRevision: 2 });
      expect(await store.getDirtyEntryMutation(mutation.entryId)).toMatchObject({ hash: await hashBytes(bytes) });
    } else {
      expect(mutation.op).toBe("delete");
    }
    return { cursor: committed.length, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
  });
  const push = createPushService(store, {
    onFileSyncStarted: () => { restored = true; },
    lookupFile,
    scan: scan.deps,
    fileReader: { readBytes: async () => bytes },
    blobClient: { uploadBlob: async () => {} },
  });
  await push.pushNow(session);
  expect(committed).toEqual(["entry-gone", "entry-restored"]);
});

it.for(["reused.jpg", "Reused.jpg"])("allows deleting the old entry when a different tracked file owns %s", async (replacement, { store }) => {
  const path = "reused.jpg";
  await store.upsertEntry(syncedEntry({ ...testFile("old", path), revision: 2, hash: "old" }));
  await createScan(store).reconcileOnce();
  await store.upsertEntry(syncedEntry({ ...testFile("replacement", replacement), revision: 1, hash: "replacement" }));
  const commit = vi.fn(async () => ({ cursor: 1, entryId: "entry-old", revision: 3 }));
  const push = createPushService(store, {
    fileReader: {
      readBytes: async () => encodeUtf8("replacement"),
      areSameFilePaths: async (a, b) => a.toLowerCase() === b.toLowerCase(),
    },
    lookupFile: async () => localFile(path, encodeUtf8("replacement")),
  });
  await push.pushNow(createPushSession(commit));
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ op: "delete", entryId: "entry-old" }));
  expect(await getLocalStateByPath(store, replacement)).toMatchObject({ entryId: "entry-replacement" });
});

it("protects a restored file when a differently capitalized path belongs to a separate file", async ({ store }) => {
  const path = "photo.jpg";
  const other = "Photo.jpg";
  const bytes = encodeUtf8("restored");
  await store.upsertEntry(syncedEntry({ ...testFile("old", path), revision: 2, hash: "old" }));
  await createScan(store).reconcileOnce();
  await store.upsertEntry(syncedEntry({ ...testFile("other", other), revision: 1, hash: await hashBytes(bytes) }));
  const lookupFile = async (name: string) => localFile(name, bytes);
  const areSameFilePaths = async () => false;
  const scan = createScan(store, {
    scanner: { listFiles: async () => [localFile(other, bytes)], lookupFile, areSameFilePaths },
  });
  const push = createPushService(store, {
    fileReader: { readBytes: async () => bytes, areSameFilePaths },
    lookupFile, scan: scan.deps,
    blobClient: { async uploadBlob() {} },
  });
  const commit = vi.fn(async () => ({ cursor: 1, entryId: "entry-old", revision: 3 }));
  await push.pushNow(createPushSession(commit));
  expect(commit).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ entryId: "entry-old", op: "upsert" }));
  expect(await getLocalStateByPath(store, other)).toMatchObject({ entryId: "entry-other" });
});

it("keeps the delete watch across the async return from verification to dispatch", async ({ store }) => {
  const file = testFile("deleted");
  await store.upsertEntry(syncedEntry({ ...file, revision: 2, hash: "old" }));
  await createScan(store).reconcileOnce();
  let verifying = false;
  let change: Promise<void> | undefined;
  const push = createPushService(store, {
    lookupFile: async () => { verifying = true; return null; },
    fileRules: {
      get includeOtherFiles() {
        // Start a writer during the final policy check, while the delete watch must still be held.
        if (verifying && !change) change = observePath(store, file.path);
        return true;
      },
    },
  });
  const session = createPushSession(async () => { throw new Error("unexpected commit"); });
  const batch = vi.spyOn(session, "commitMutations");
  await expect(push.pushNow(session)).rejects.toBeInstanceOf(SyncStateChangedError);
  expect(change).toBeDefined();
  await change;
  expect(batch).not.toHaveBeenCalled();
});
