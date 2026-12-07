import { expect, vi } from "vitest";
import { SyncStateChangedError } from "../../errors";
import { queueMutation, syncedEntry } from "../../test-support/fixtures/sync";
import { observePath } from "./event-helpers";
import { it } from "../../test-support/memory/store-test";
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
  await queueMutation(store, { entryId: "0", mutationId: "rename", path: "0.md", blobId: "blob", hash: "hash" });
  const dirty = await store.getDirtyEntryMutation("0");
  const entries = Array.from({ length: count }, (_, i) => {
    const entryId = String(i);
    const local = syncedEntry({ entryId, path: `${i}.md`, blobId: "blob", hash: "hash" });
    const remote = { ...local, path: `${(i + 1) % count}.md` };
    return { entryId, local, remote, dirty: i === 0 ? dirty : null };
  });
  vi.spyOn(store, "listReconcileEntryStates").mockResolvedValue(entries);
  const written: (string | null)[][] = [];
  const transact = store.transactEntries.bind(store);
  const apply = vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
    transact(reads, (rows, hashes) => {
      const writes = decide(rows, hashes);
      written.push(writes?.put.map(record => record.localPath) ?? []);
      return writes;
    }));
  await createReconcileService(store, { scanner: scanFiles(), isDeviceFileExcluded: () => true }).reconcileOnce();
  expect(apply).toHaveBeenCalledOnce();
  expect(written[0]).toEqual(entries.map(entry => entry.remote.path));
});
