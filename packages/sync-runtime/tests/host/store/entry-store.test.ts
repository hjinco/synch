import { expect, vi } from "bun:test";
import { it } from "../../support/memory/store-test";
import { commitPushEntries, getEntryStateById } from "../../support/entries";
import { syncedEntry, testFile } from "../../support/fixtures/sync";
import { countEntryProgress } from "@synch/sync-runtime/store";

it("checks the snapshot inside the transaction and copies only accepted host blobs", async ({
  store,
}) => {
  const entry = syncedEntry({ ...testFile("note"), hash: "hash", revision: 1 });
  await store.upsertEntry(entry);
  const next = (await getEntryStateById(store, entry.entryId))!;
  const bytes = new Uint8Array([0, 1, 2, 3]).subarray(1, 3);
  const read = vi.fn(() => bytes);
  const blob = {
    blobId: "blob",
    hash: "hash",
    cachedAt: 1,
    get encryptedBytes() {
      return read();
    },
  };
  const transact = store.transactEntries.bind(store);
  vi.spyOn(store, "transactEntries").mockImplementation((reads, decide) =>
    transact(reads, (rows, hashes) => {
      const writes = decide(rows, hashes);
      if (writes) {
        expect(writes.blobs[0]).toMatchObject({ role: "base", refEntryId: null });
        expect(writes.blobs[0]!.encryptedBytes).not.toBe(bytes);
      }
      return writes;
    }),
  );
  const stale = commitPushEntries(store, [{ expected: null, next, blob }]);
  expect(store.transactEntries).toHaveBeenCalledOnce();
  expect(await stale).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(await commitPushEntries(store, [{ expected: next, next, blob }])).toBe(true);
  expect(read).toHaveBeenCalledOnce();
  expect((await store.getBlob("blob"))?.encryptedBytes).toEqual(new Uint8Array([1, 2]));
  const [rows] = await store.readEntries(["all"]);
  expect(countEntryProgress(rows!)).toEqual(await store.countSyncProgress());
});
