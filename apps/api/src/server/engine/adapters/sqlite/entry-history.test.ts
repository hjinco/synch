import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it } from "vitest";

import { decideDeletedEntryPurge } from "../../domain/replication/entry-policy";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
  testSession,
} from "../../../../../test/helpers/sqlite-coordinator";

afterEach(() => {
  closeAllTestSqliteCoordinators();
});

async function commit(
  coordinator: Pick<Awaited<ReturnType<typeof createSqliteCoordinator>>, "commitV3" | "sealBlock">,
  entryId: string,
  mutationId: string,
  baseRevision: number,
) {
  const session = testSession();
  return coordinator.commitV3(session, {
    mutations: [
      coordinator.sealBlock(session, {
        mutationId,
        entryId,
        baseRevision,
        metadata: `ciphertext-${mutationId}`,
      }),
    ],
  });
}

describe("sqlite backend: entry state listing", () => {
  it("intersects the page key with the open lower and closed upper cursor bounds", async () => {
    const { entryStore } = await createSqliteCoordinator();
    const sequences = [1, 2, 2, 3, 4, 4, 5];
    const ids = sequences.map((_, i) => testId(`entry-${i}`)).sort();
    for (const [i, updatedSeq] of sequences.entries()) {
      entryStore.upsertEntry({
        entryId: ids[i],
        revision: 1,
        blobId: null,
        encryptedMetadata: "encrypted",
        deleted: false,
        updatedSeq,
        updatedAt: 1,
        updatedByUserId: "user",
        updatedByLocalVaultId: testId("local"),
        lastMutationId: testId(`mutation-${i}`),
      });
    }
    const pageAfter = (i: number) =>
      entryStore
        .listEntryStates(2, 4, { updatedSeq: sequences[i], entryId: ids[i] }, 10)
        .map((row) => row.entryId);
    expect(pageAfter(0)).toEqual(ids.slice(3, 6));
    expect(pageAfter(1)).toEqual(ids.slice(3, 6));
    expect(pageAfter(3)).toEqual(ids.slice(4, 6));
    expect(pageAfter(4)).toEqual([ids[5]]);
    expect(pageAfter(6)).toEqual([]);
  });

  it("filters recovery pages, including tombstones, within the snapshot", async () => {
    const { entryStore } = await createSqliteCoordinator();
    for (let index = 1; index <= 4; index++) {
      entryStore.upsertEntry({
        entryId: testId(`entry-${index}`),
        revision: 2,
        blobId: null,
        encryptedMetadata: "encrypted",
        deleted: index === 3,
        updatedSeq: index,
        updatedAt: 1,
        updatedByUserId: "user",
        updatedByLocalVaultId: testId("local"),
        lastMutationId: testId(`mutation-${index}`),
      });
    }
    const ids = [
      testId("entry-1"),
      testId("entry-3"),
      testId("entry-4"),
      testId("missing"),
      testId("entry-1"),
    ];
    expect(entryStore.listEntryStates(0, 3, null, 10, ids)).toHaveLength(2);
    const first = entryStore.listEntryStates(0, 3, null, 1, ids);
    expect(first.map((entry) => entry.entryId)).toEqual([testId("entry-1")]);
    expect(
      entryStore.listEntryStates(0, 3, { updatedSeq: 1, entryId: testId("entry-1") }, 1, ids),
    ).toMatchObject([{ entryId: testId("entry-3"), deleted: true }]);
    expect(entryStore.listEntryStates(1, 3, null, 10, ids).map((entry) => entry.entryId)).toEqual([
      testId("entry-3"),
    ]);
    expect(entryStore.listEntryStates(0, 3, null, 10, [])).toEqual([]);
  });

  it("lists stored encrypted blob sizes without dropping entries with no blob", async () => {
    const { entryStore, blobStore } = await createSqliteCoordinator();
    blobStore.persistStage(testId("blob-sized"), { sizeBytes: 4097, now: 1, deleteAfter: 100 });
    for (const [index, blobId] of [testId("blob-sized"), null, testId("missing-blob")].entries()) {
      entryStore.upsertEntry({
        entryId: testId(`entry-${index}`),
        revision: 1,
        blobId,
        encryptedMetadata: "encrypted",
        deleted: index === 1,
        updatedSeq: index + 1,
        updatedAt: 1,
        updatedByUserId: "user",
        updatedByLocalVaultId: testId("local"),
        lastMutationId: testId(`mutation-${index}`),
      });
    }
    expect(entryStore.listEntryStates(0, 3, null, 10).map((entry) => entry.blobSize)).toEqual([
      4097,
      null,
      null,
    ]);
  });

  it("pages entries by (updated_seq, entry_id) after the given cursor", async () => {
    const coordinator = await createSqliteCoordinator();
    const { entryStore } = coordinator;

    await commit(coordinator, testId("entry-1"), testId("m1"), 0);
    await commit(coordinator, testId("entry-2"), testId("m2"), 0);
    await commit(coordinator, testId("entry-3"), testId("m3"), 0);

    const firstPage = entryStore.listEntryStates(0, 3, null, 2);
    expect(firstPage.map((row) => row.entryId)).toEqual([testId("entry-1"), testId("entry-2")]);

    const secondPage = entryStore.listEntryStates(
      0,
      3,
      { updatedSeq: firstPage[1].updatedSeq, entryId: firstPage[1].entryId },
      2,
    );
    expect(secondPage.map((row) => row.entryId)).toEqual([testId("entry-3")]);
  });
});

describe("sqlite backend: entry history", () => {
  it("uses stored expiry for listing, restoring and deleted-entry recovery before GC", async () => {
    const { historyStore, entryStore } = await createSqliteCoordinator();
    entryStore.upsertEntry({
      entryId: testId("deleted"),
      revision: 2,
      blobId: null,
      encryptedMetadata: "encrypted",
      deleted: true,
      updatedSeq: 2,
      updatedAt: 100,
      updatedByUserId: "user",
      updatedByLocalVaultId: testId("local"),
      lastMutationId: testId("delete"),
    });
    for (const [versionId, expiresAt] of [
      [testId("short"), 200],
      [testId("long"), 500],
    ] as const) {
      historyStore.insertEntryVersion({
        versionId,
        entryId: testId("deleted"),
        sourceRevision: 1,
        opType: "upsert",
        blobId: testId("blob"),
        encryptedMetadata: "encrypted",
        reason: "auto",
        bucketStartMs: null,
        createdAt: 100,
        expiresAt,
        createdByUserId: "user",
        createdByLocalVaultId: testId("local"),
      });
    }
    expect(
      historyStore.listEntryVersions(testId("deleted"), null, 200, 10).map((row) => row.versionId),
    ).toEqual([testId("long")]);
    expect(historyStore.readRestoreSource(testId("deleted"), testId("short"))).toMatchObject({
      expiresAt: 200,
    });
    expect(historyStore.readRestoreSource(testId("deleted"), testId("long"))).toMatchObject({
      expiresAt: 500,
    });
    expect(historyStore.hasRestorableHistory(testId("deleted"), 499)).toBe(true);
    expect(entryStore.listDeletedEntries(null, 499, 10)).toHaveLength(1);
    expect(historyStore.listEntryVersions(testId("deleted"), null, 500, 10)).toEqual([]);
    expect(historyStore.hasRestorableHistory(testId("deleted"), 500)).toBe(false);
    expect(entryStore.listDeletedEntries(null, 500, 10)).toEqual([]);
    historyStore.expireEntryVersions(200);
    expect(historyStore.readRestoreSource(testId("deleted"), testId("short"))).toBeNull();
    expect(
      historyStore.listEntryVersions(testId("deleted"), null, 0, 10).map((row) => row.versionId),
    ).toEqual([testId("long")]);
    historyStore.expireEntryVersions(500);
    expect(historyStore.listEntryVersions(testId("deleted"), null, 0, 10)).toEqual([]);
  });

  it("captures an auto version on a second mutation and lists it", async () => {
    const { commitV3, unitOfWork, historyStore } = await createSqliteCoordinator();
    const blobId = testId("blob-1");
    unitOfWork.run(({ blobs, entries, state }) => {
      blobs.persistStage(blobId, { sizeBytes: 10, now: 100, deleteAfter: 200 });
      blobs.updateState(blobId, "live", null);
      entries.upsertEntry({
        entryId: testId("entry-1"),
        revision: 1,
        blobId,
        encryptedMetadata: envelope("v1"),
        deleted: false,
        updatedSeq: 1,
        updatedAt: 100,
        updatedByUserId: "user-1",
        updatedByLocalVaultId: testId("local-vault-1"),
        lastMutationId: testId("m1"),
      });
      state.saveCommit(1, 100);
    });
    await commitV3(testSession(), {
      mutations: [
        {
          mutationId: testId("m2"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 1,
          contentRef: { rootKind: "whole", rootId: blobId },
          encryptedMetadata: envelope("v2"),
        },
      ],
    });

    const versions = historyStore.listEntryVersions(testId("entry-1"), null, 0, 10);
    expect(versions.length).toBeGreaterThanOrEqual(1);
    expect(versions[0]).toMatchObject({ sourceRevision: 2, reason: "auto" });
  });

  it("rejects purging a deleted entry with no restorable history", async () => {
    const { unitOfWork, entryStore } = await createSqliteCoordinator();
    entryStore.upsertEntry({
      entryId: testId("entry-1"),
      revision: 1,
      blobId: null,
      encryptedMetadata: envelope("deleted"),
      deleted: true,
      updatedSeq: 1,
      updatedAt: 100,
      updatedByUserId: "user-1",
      updatedByLocalVaultId: testId("local-vault-1"),
      lastMutationId: testId("m-delete"),
    });

    const decision = unitOfWork.run((stores) =>
      decideDeletedEntryPurge({
        current: stores.entries.readEntry(testId("entry-1")),
        receivedRevision: 1,
        hasRestorableHistory: stores.versions.hasRestorableHistory(testId("entry-1"), 0),
      }),
    );
    expect(decision).toEqual({ kind: "no_history" });
  });
});
