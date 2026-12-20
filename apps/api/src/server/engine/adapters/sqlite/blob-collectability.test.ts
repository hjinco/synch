import { testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSqliteCoordinator,
  closeAllTestSqliteCoordinators,
} from "../../../../../test/helpers/sqlite-coordinator";
import { decideBlobCollection } from "../../domain/blobs/gc-policy";
import {
  claimForDeletion,
  eligibleClaims,
  settleDeletion,
} from "../../application/blobs/accounting";
import { canReadBlob } from "../../application/blobs/references";
import type { BlobState } from "../../domain/blobs/model";

afterEach(closeAllTestSqliteCoordinators);

describe("SQL and domain GC contract", () => {
  it("agrees at reference, retention, state and grace-period boundaries for reads and deletes", async () => {
    const { unitOfWork } = await createSqliteCoordinator();
    const now = 1000;
    const expected: string[] = [];
    const withRetries: string[] = [];
    let count = 0;
    unitOfWork.run((stores) => {
      for (const state of ["staged", "live", "pending_delete", "deleting"] satisfies BlobState[]) {
        for (const deleteAfter of [null, now - 1, now, now + 1]) {
          for (const current of [false, true]) {
            for (const historyExpiry of [null, now - 1, now, now + 1]) {
              const id = testId(`blob-${count++}`);
              stores.blobs.persistStage(id, {
                sizeBytes: 1,
                now: 1,
                deleteAfter: 1,
              });
              stores.blobs.updateState(id, state, deleteAfter);
              if (current)
                stores.entries.upsertEntry({
                  entryId: id,
                  revision: 1,
                  blobId: id,
                  encryptedMetadata: "ciphertext",
                  deleted: false,
                  updatedSeq: 1,
                  updatedAt: 1,
                  updatedByUserId: "user",
                  updatedByLocalVaultId: testId("local"),
                  lastMutationId: id,
                });
              if (historyExpiry !== null)
                stores.versions.insertEntryVersion({
                  versionId: id,
                  entryId: id,
                  sourceRevision: 1,
                  opType: "upsert",
                  blobId: id,
                  encryptedMetadata: "ciphertext",
                  reason: "auto",
                  bucketStartMs: 0,
                  createdAt: 1,
                  expiresAt: historyExpiry,
                  createdByUserId: "user",
                  createdByLocalVaultId: testId("local"),
                });
              const facts = {
                state,
                deleteAfter,
                hasCurrentReference: current,
                hasRetainedHistory: historyExpiry !== null && historyExpiry > now,
              };
              expect(stores.blobReferences.read(id, now)).toMatchObject({
                hasCurrentReference: facts.hasCurrentReference,
                hasRetainedHistory: facts.hasRetainedHistory,
              });
              const read = canReadBlob(stores, id, now);
              const readable =
                state === "live" ||
                state === "staged" ||
                (state === "pending_delete" && (current || facts.hasRetainedHistory));
              expect(read).toBe(readable);
              const unpinned = !current && !facts.hasRetainedHistory;
              const collectible =
                unpinned &&
                (state === "staged" || state === "pending_delete") &&
                deleteAfter !== null &&
                deleteAfter <= now;
              expect(decideBlobCollection(facts, now).kind === "collectible").toBe(collectible);
              expect(eligibleClaims(stores.gc, [id], now).length > 0).toBe(collectible);
              if (collectible) expected.push(id);
              if (
                collectible ||
                (unpinned && state === "deleting" && deleteAfter !== null && deleteAfter <= now + 1)
              ) {
                withRetries.push(id);
              }
            }
          }
        }
      }
      stores.state.adjustStorageUsedBytes(count);
    });
    const ids = Array.from({ length: count }, (_, i) => testId(`blob-${i}`));
    expect(eligibleClaims(unitOfWork.stores.gc, ids, now, now + 1).sort()).toEqual(
      withRetries.sort(),
    );
    const claims = unitOfWork.run((stores) =>
      claimForDeletion(stores, ids, (id) => `vault/${id}`, now),
    );
    expect(claims.map((c) => c.blobId).sort()).toEqual(expected.sort());
    const deleted = unitOfWork.run((stores) => settleDeletion(stores, claims));
    expect(deleted.map((row) => row.blobId).sort()).toEqual(expected);
    expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(count - expected.length);
  });

  it("moves a bounded page of pinned rows aside so later candidates become reachable", async () => {
    const { unitOfWork } = await createSqliteCoordinator();
    unitOfWork.run((stores) => {
      for (let i = 0; i < 12; i++) {
        const id = testId(`blob-${String(i).padStart(2, "0")}`);
        stores.blobs.persistStage(id, { sizeBytes: 1, now: 1, deleteAfter: 2 });
        if (i < 10)
          stores.entries.upsertEntry({
            entryId: id,
            revision: 1,
            blobId: id,
            encryptedMetadata: "ciphertext",
            deleted: false,
            updatedSeq: 1,
            updatedAt: 1,
            updatedByUserId: "user",
            updatedByLocalVaultId: testId("local"),
            lastMutationId: id,
          });
      }
    });
    const { gc } = unitOfWork.stores;
    const first = gc.dueBlobIds(2, 10, 2);
    expect(first).toHaveLength(10);
    expect(
      unitOfWork.run((stores) => claimForDeletion(stores, first, (id) => `vault/${id}`, 2)),
    ).toEqual([]);
    const next = gc.dueBlobIds(2, 1, 2);
    expect(eligibleClaims(gc, next, 2)).toEqual([testId("blob-10")]);
  });
});
