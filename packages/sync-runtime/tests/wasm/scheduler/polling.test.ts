import { expect, vi } from "bun:test";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { listing } from "../../../src/host/local";
import { useTestTimers } from "../../support/clock/timers";
import { createDeferred } from "../../support/clock/deferred";
import { clearLocalState } from "../../support/entries";
import { createTestContentRuntime } from "../../support/fixtures/content-runtime";
import { createToken, syncedEntry, TEST_VAULT_KEY } from "../../support/fixtures/sync";
import { attachTestStore, testSelection } from "../../support/platform";
import { localFile } from "../../support/scenarios/operations";
import { createVaultAdapter, encryptTestBlob, servePage } from "../../support/scenarios/pull";
import { scheduledRuntime } from "../../support/scheduler";
import { downloadFixture } from "../../support/vault";
import { it } from "./helpers";

const selection = {
  fileRules: { includedHiddenFolders: [".assets"] },
  vaultConfigRules: { enabled: true },
};

it("starts one JS polling timer and clears it on stop", async ({ sync }) => {
  useTestTimers();
  const listFiles = vi.fn(async () => []);
  const loop = await sync.create({ scanner: { listFiles }, selection });
  await loop.startTransfers();
  await loop.startTransfers();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(listFiles).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(listFiles).toHaveBeenCalledOnce();
  loop.stopTransfers();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listFiles).toHaveBeenCalledOnce();
});

it("discovers a missed ordinary create without rereading unchanged notes or requiring hidden folders", async ({ sync, store }) => {
  useTestTimers();
  const stable = localFile("known.md", encodeUtf8("old"));
  await store.upsertEntry(syncedEntry({
    entryId: crypto.randomUUID(), path: stable.path, hash: await hashBytes(await stable.readBytes()),
    blobId: "blob", localMtime: stable.mtime, localSize: stable.size,
  }));
  const read = vi.spyOn(stable, "readBytes");
  const files = [stable];
  const listFiles = vi.fn(async () => files.slice());
  const queued = createDeferred();
  const loop = await sync.create({
    scanner: { listFiles }, selection: { fileRules: { includedHiddenFolders: [] }, vaultConfigRules: { enabled: false } },
    shouldDeferSyncWork: () => true, onLocalChangeQueued: queued.resolve, onError: queued.reject,
  });
  await loop.startAutoSync();
  files.push(localFile("missed.md", encodeUtf8("new")));
  await vi.advanceTimersByTimeAsync(14 * 60_000);
  expect(listFiles).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  await queued.promise;
  expect(listFiles).toHaveBeenCalledTimes(2);
  expect(read).not.toHaveBeenCalled();
  expect(await store.listDirtyEntries()).toMatchObject([{ hash: await hashBytes(encodeUtf8("new")), op: "upsert" }]);
  const [rows] = await store.readEntries(["all"]);
  expect(rows.some(row => row.localPath === "missed.md")).toBe(false);
});

it("checks hidden files and settings without reopening the index until the full scan is due", async ({ sync, store }) => {
  useTestTimers();
  const files = ["note.md", ".assets/note.md", ".obsidian/app.json"].map(path => localFile(path, encodeUtf8("file")));
  for (const file of files) {
    await store.upsertEntry(syncedEntry({
      entryId: crypto.randomUUID(), path: file.path, hash: await hashBytes(await file.readBytes()),
      blobId: "blob", localMtime: file.mtime, localSize: file.size,
    }));
  }
  const listFiles = vi.fn(async () => files.slice(0, 2));
  const listHiddenFiles = vi.fn(async () => [files[1]]);
  const configFiles = vi.fn(async () => [files[2]]);
  const loop = await sync.create({ scanner: { listFiles, listHiddenFiles }, configFiles, selection });
  await loop.startAutoSync();
  expect(listFiles).toHaveBeenCalledOnce();
  const index = vi.spyOn(store, "scanEntries");
  await vi.advanceTimersByTimeAsync(14 * 60_000);
  expect(listHiddenFiles).toHaveBeenCalledTimes(14);
  expect(configFiles).toHaveBeenCalledTimes(15);
  expect(listFiles).toHaveBeenCalledOnce();
  expect(index).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listFiles).toHaveBeenCalledTimes(2);
  expect(index).toHaveBeenCalledOnce();
  expect(await store.listDirtyEntries()).toEqual([]);
});

it("reconciles across the entire vault when a note moves into a hidden folder", async ({ sync, store }) => {
  useTestTimers();
  const file = localFile("note.md", encodeUtf8("note"));
  const entryId = crypto.randomUUID();
  const bytes = await file.readBytes();
  const hash = await hashBytes(bytes);
  await store.upsertEntry(syncedEntry({
    entryId, path: file.path, hash,
    blobId: "blob", localMtime: file.mtime, localSize: file.size,
  }));
  await store.putBlob({
    blobId: "blob", hash, encryptedBytes: await encryptTestBlob("blob", bytes),
    role: "remote", refEntryId: entryId, cachedAt: 1,
  });
  const listFiles = vi.fn(async () => [file]);
  const queued = createDeferred();
  const loop = await sync.create({
    scanner: { listFiles, listHiddenFiles: async () => [file] }, selection,
    shouldDeferSyncWork: () => true, onLocalChangeQueued: queued.resolve, onError: queued.reject,
  });
  await loop.startAutoSync();
  file.path = ".assets/note.md";
  await vi.advanceTimersByTimeAsync(60_000);
  await queued.promise;
  expect(listFiles).toHaveBeenCalledTimes(2);
  const [rows] = await store.readEntries(["all"]);
  expect(rows).toMatchObject([{ entryId, localPath: file.path, localDeleted: false }]);
  expect(await store.listDirtyEntries()).toMatchObject([{ entryId, op: "upsert" }]);
});

it("rechecks settings metadata and only remembers a successfully committed listing", async ({ sync, store }) => {
  useTestTimers();
  const setting = localFile(".obsidian/app.json", encodeUtf8("{}"));
  await store.upsertEntry(syncedEntry({
    entryId: "settings", path: setting.path, hash: await hashBytes(await setting.readBytes()),
    blobId: "blob", localMtime: setting.mtime, localSize: setting.size,
  }));
  const listFiles = vi.fn(async () => []);
  const listHiddenFiles = vi.fn(async () => []);
  const onError = vi.fn();
  const loop = await sync.create({
    scanner: { listFiles, listHiddenFiles }, selection,
    configFiles: async () => [setting], shouldDeferSyncWork: () => true, onError,
  });
  await loop.reconcileOnce();
  await loop.startTransfers();
  setting.mtime++;
  const error = new Error("scan failed");
  vi.spyOn(store, "scanEntries").mockRejectedValueOnce(error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onError).toHaveBeenCalledWith(error);
  expect(listFiles).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listFiles).toHaveBeenCalledTimes(3);
  expect(listHiddenFiles).toHaveBeenCalledOnce();
  expect(onError).toHaveBeenCalledOnce();
});

it("detects deletion after a hidden file appeared only during path lookup", async ({ sync, store }) => {
  useTestTimers();
  const file = localFile(".assets/file.png", Uint8Array.of(1));
  await store.upsertEntry(syncedEntry({
    entryId: "hidden", path: file.path, hash: await hashBytes(await file.readBytes()),
    blobId: "blob", localMtime: file.mtime, localSize: file.size,
  }));
  const lookupFile = vi.fn(async (): Promise<typeof file | null> => null).mockResolvedValueOnce(file);
  const queued = createDeferred();
  const loop = await sync.create({
    scanner: { listFiles: async () => [], listHiddenFiles: async () => [], lookupFile },
    selection, shouldDeferSyncWork: () => true, onLocalChangeQueued: queued.resolve, onError: queued.reject,
  });
  await loop.startAutoSync();
  expect(lookupFile).toHaveBeenCalledWith(file.path);
  expect(await store.listDirtyEntries()).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lookupFile).toHaveBeenCalledTimes(2);
  await queued.promise;
  expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "hidden", op: "delete" }]);
});

it("rechecks a listed hidden file that disappeared at lookup and came back with the same stat", async ({ sync, store }) => {
  useTestTimers();
  const file = localFile(".assets/new.png", Uint8Array.of(2));
  await store.upsertEntry(syncedEntry({
    entryId: "hidden", path: file.path, hash: await hashBytes(Uint8Array.of(1)), blobId: "blob",
  }));
  await clearLocalState(store, "hidden");
  const lookupFile = vi.fn(async (): Promise<typeof file | null> => file).mockResolvedValueOnce(null);
  const queued = createDeferred();
  const loop = await sync.create({
    scanner: { listFiles: async () => [file], listHiddenFiles: async () => [file], lookupFile },
    selection, shouldDeferSyncWork: () => true, onLocalChangeQueued: queued.resolve, onError: queued.reject,
  });
  await loop.startAutoSync();
  expect(lookupFile).toHaveBeenCalledOnce();
  expect(await store.listDirtyEntries()).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lookupFile).toHaveBeenCalledTimes(2);
  await queued.promise;
  expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "hidden", op: "upsert" }]);
});

it("detects deletion of a hidden file installed by a pull between two empty listings", async ({ store, onTestFinished }) => {
  useTestTimers();
  const path = ".assets/photo.png";
  const { session, blobClient } = await servePage(1, [
    { path, entryId: "photo", blobId: "blob", body: "download" },
  ]);
  const vault = createVaultAdapter();
  const scanner = { listFiles: vi.fn(async () => []), listHiddenFiles: async () => [] };
  const contentRuntime = createTestContentRuntime();
  const onError = vi.fn();
  const queued = createDeferred();
  let defer = false;
  const loop = scheduledRuntime({
    realtimeClient: { openSession: async () => session }, shouldDeferSyncWork: () => defer, onError,
    onLocalChangeQueued: queued.resolve,
  }, {
    ...testSelection(selection), contentRuntime,
    vault: {
      ...downloadFixture({
        contentRuntime, vaultAdapter: vault, getRemoteVaultKey: () => TEST_VAULT_KEY,
        getSyncToken: async () => createToken(), blobClient,
      }),
      ...listing({ contentRuntime, scanner }),
    },
  });
  onTestFinished(() => loop.dispose());
  await attachTestStore(loop, store);
  await loop.startAutoSync();
  loop.advanceCursor();
  await loop.waitForTransfers();
  expect(onError).not.toHaveBeenCalled();
  expect(vault.text(path)).toBe("download");
  defer = true;
  await vault.remove(path);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(scanner.listFiles).toHaveBeenCalledTimes(2);
  await queued.promise;
  expect(await store.listDirtyEntries()).toMatchObject([{ entryId: "photo", op: "delete" }]);
});

it("discards a late poll after stop and falls back to a full listing on an uncertain read", async ({ sync }) => {
  useTestTimers();
  const gate = createDeferred();
  const listFiles = vi.fn(async () => []);
  const listHiddenFiles = vi.fn(async () => {
    await gate.promise;
    throw new Error("unstable folder");
  }).mockRejectedValueOnce(new Error("retry listing"));
  const loop = await sync.create({ scanner: { listFiles, listHiddenFiles }, selection });
  await loop.startAutoSync();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listFiles).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listHiddenFiles).toHaveBeenCalledTimes(2);
  loop.stopTransfers();
  gate.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(listFiles).toHaveBeenCalledTimes(2);
});
