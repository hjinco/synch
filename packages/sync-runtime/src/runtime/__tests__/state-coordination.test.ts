import { expect, vi } from "vitest";
import { SyncStateChangedError } from "../../errors";
import { withSyncState } from "../../state/coordination";
import { it } from "../../test-support/memory/store-test";
import { createReconcileService, localFile, scanFiles } from "./reconcile-helpers";

it("rebuilds a Rust scan invalidated by a standalone writer on the same store", async ({ store }) => {
  const file = localFile("note.md", new Uint8Array([1]));
  const listFiles = vi.fn(async () => [file]);
  listFiles.mockImplementationOnce(async () => {
    await withSyncState(store, { paths: [file.path] }, async () => {});
    return [file];
  });
  await createReconcileService(store, { scanner: { listFiles } }).reconcileOnce();
  expect(listFiles).toHaveBeenCalledTimes(2);
  expect(await store.listDirtyEntries()).toHaveLength(1);
});

it("propagates the original write error without replay and releases the Rust lock", async ({ store }) => {
  const file = localFile("note.md", new Uint8Array([1]));
  const failure = new SyncStateChangedError();
  const apply = vi.spyOn(store, "applyReconcileEntryUpdates").mockRejectedValueOnce(failure);
  const scan = createReconcileService(store, { scanner: scanFiles(file) });
  await expect(scan.reconcileOnce()).rejects.toBe(failure);
  expect(apply).toHaveBeenCalledTimes(1);
  await withSyncState(store, { paths: [file.path] }, async () => {});
});
