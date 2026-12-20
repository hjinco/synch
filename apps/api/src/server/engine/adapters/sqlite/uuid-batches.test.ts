import { afterEach, expect, it } from "vitest";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
} from "../../../../../test/helpers/sqlite-coordinator";
import { claimForDeletion, settleDeletion } from "../../application/blobs/accounting";

afterEach(closeAllTestSqliteCoordinators);

it("merges filtered UUID pages in SQLite order and deduplicates across batches", async () => {
  const { entryStore } = await createSqliteCoordinator();
  const ids = Array.from({ length: 100 }, () => crypto.randomUUID()).sort();
  for (const entryId of ids) {
    entryStore.upsertEntry({
      entryId,
      revision: 1,
      blobId: null,
      encryptedMetadata: "encrypted",
      deleted: false,
      updatedSeq: 1,
      updatedAt: 1,
      updatedByUserId: "user",
      updatedByLocalVaultId: crypto.randomUUID(),
      lastMutationId: crypto.randomUUID(),
    });
  }
  const filter = [...ids].reverse();
  filter[99] = filter[0];
  expect(entryStore.listEntryStates(0, 1, null, 100, filter)).toHaveLength(99);
  const page = entryStore.listEntryStates(0, 1, null, 15, [...ids].reverse());
  expect(page.map((row) => row.entryId)).toEqual(ids.slice(0, 15));
  const after = { updatedSeq: 1, entryId: ids[14] };
  expect(entryStore.listEntryStates(0, 1, after, 100, filter).map((row) => row.entryId)).toEqual(
    ids.slice(15),
  );
});

it("claims and settles a full UUID GC page without charging twice or deleting a pinned blob", async () => {
  const { unitOfWork } = await createSqliteCoordinator();
  const ids = Array.from({ length: 100 }, () => crypto.randomUUID());
  unitOfWork.run(({ blobs, entries, state }) => {
    for (const id of ids) blobs.persistStage(id, { now: 1, sizeBytes: 2, deleteAfter: 2 });
    entries.upsertEntry({
      entryId: crypto.randomUUID(),
      revision: 1,
      blobId: ids[99],
      encryptedMetadata: "encrypted",
      deleted: false,
      updatedSeq: 1,
      updatedAt: 1,
      updatedByUserId: "user",
      updatedByLocalVaultId: crypto.randomUUID(),
      lastMutationId: crypto.randomUUID(),
    });
    state.adjustStorageUsedBytes(200);
  });
  const { gc, blobs, state } = unitOfWork.stores;
  const due = gc.dueBlobIds(2, 100, 2);
  expect(due).toHaveLength(100);
  const claims = unitOfWork.run((stores) =>
    claimForDeletion(stores, due, (id) => `vault/${id}`, 2),
  );
  expect(claims).toEqual(
    ids
      .slice(0, 99)
      .sort()
      .map((blobId) => ({
        blobId,
        storageKey: `vault/${blobId}`,
        generation: null,
      })),
  );
  expect(blobs.readBlob(ids[99])?.deleteAfter).toBeNull();
  unitOfWork.run((stores) => settleDeletion(stores, [...claims, claims[0]]));
  expect(state.readStorageUsedBytes()).toBe(2);
  expect(gc.dueBlobIds(3, 100, 3)).toEqual([]);
});
