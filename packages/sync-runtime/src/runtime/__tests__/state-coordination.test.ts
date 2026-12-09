import { expect, vi } from "vitest";
import { SyncStateChangedError } from "../../errors";
import { queueMutation, syncedEntry } from "../../test-support/fixtures/sync";
import { observePath } from "./event-helpers";
import { it } from "../../test-support/memory/store-test";
import { applyRemoteState } from "../../test-support/entries";
import { createReconcileService, localFile, scanFiles } from "./reconcile-helpers";

it("rebuilds a Rust scan invalidated by a standalone writer on the same store", async ({ store }) => {
  const file = localFile("note.md", new Uint8Array([1]));
  const listFiles = vi.fn(async () => [file]);
  listFiles.mockImplementationOnce(async () => {
    await observePath(store, file.path);
    return [file];
  });
  await createReconcileService(store, { scanner: { listFiles } }).reconcileOnce();
  expect(listFiles).toHaveBeenCalledTimes(2);
  expect(await store.listDirtyEntries()).toHaveLength(1);
});

it("propagates the original write error without replay and releases the Rust lock", async ({ store }) => {
  const file = localFile("note.md", new Uint8Array([1]));
  const failure = new SyncStateChangedError();
  const apply = vi.spyOn(store, "transactEntries").mockRejectedValueOnce(failure);
  const scan = createReconcileService(store, { scanner: scanFiles(file) });
  await expect(scan.reconcileOnce()).rejects.toBe(failure);
  expect(apply).toHaveBeenCalledTimes(1);
  await observePath(store, file.path);
});

it("restores a rename cycle across many files in one store transaction", async ({ store }) => {
  const count = 501;
  const remotes: string[] = [];
  for (let i = 0; i < count; i++) {
    const local = syncedEntry({ entryId: String(i), path: `Private/${i}.md`, blobId: "blob", hash: "hash" });
    await store.upsertEntry(local);
    remotes.push(`Private/${(i + 1) % count}.md`);
  }
  // Every remote path is another entry's local path.
  for (let i = 0; i < count; i++) {
    await applyRemoteState(store, {
      entryId: String(i), path: remotes[i]!, revision: 1, blobId: "blob", hash: "hash", deleted: false, updatedAt: 1,
    });
  }
  await queueMutation(store, { entryId: "0", mutationId: "rename", path: "Private/0.md", blobId: "blob", hash: "hash" });
  const written: (string | null)[][] = [];
  const transact = store.transactEntries.bind(store);
  const apply = vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
    transact(reads, (rows, hashes) => {
      const writes = decide(rows, hashes);
      written.push(writes?.put.map(record => record.localPath) ?? []);
      return writes;
    }));
  await createReconcileService(store, { scanner: scanFiles(), fileRules: { excludedFolders: ["Private"] } }).reconcileOnce();
  expect(apply).toHaveBeenCalledOnce();
  expect(written[0]).toEqual(remotes);
});
