import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it } from "vitest";

import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
  testSession,
} from "../../../../../test/helpers/sqlite-coordinator";

afterEach(() => {
  closeAllTestSqliteCoordinators();
});

describe("sqlite backend: mutation commits", () => {
  it("accepts a fresh upsert and advances the cursor", async () => {
    const { commitV3, sealBlock, entryStore } = await createSqliteCoordinator();
    const session = testSession();

    const result = await commitV3(session, {
      mutations: [
        sealBlock(session, {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          baseRevision: 0,
          metadata: "ciphertext-a",
        }),
      ],
    });

    expect(result.results).toMatchObject([
      {
        status: "accepted",
        mutationId: testId("mutation-1"),
        entryId: testId("entry-1"),
        revision: 1,
      },
    ]);
    expect(entryStore.readEntry(testId("entry-1"))).toMatchObject({
      entryId: testId("entry-1"),
      revision: 1,
      encryptedMetadata: envelope("ciphertext-a"),
      deleted: false,
    });
  });

  it("rejects duplicate mutation ids for different requests within the same batch", async () => {
    const { commitV3, sealBlock } = await createSqliteCoordinator();
    const session = testSession();
    const first = sealBlock(session, {
      mutationId: testId("dup"),
      entryId: testId("entry-1"),
      baseRevision: 0,
      metadata: "a",
    });
    const second = { ...first, entryId: testId("entry-2"), encryptedMetadata: envelope("b") };

    const result = await commitV3(session, {
      mutations: [first, second],
    });

    expect(result.results).toMatchObject([
      { status: "accepted", mutationId: testId("dup") },
      { status: "rejected", mutationId: testId("dup"), code: "mutation_conflict" },
    ]);
  });

  it("rejects a stale base revision", async () => {
    const { commitV3, sealBlock } = await createSqliteCoordinator();
    const session = testSession();
    const commit = (mutationId: string, baseRevision: number) =>
      commitV3(session, {
        mutations: [
          sealBlock(session, {
            mutationId,
            entryId: testId("entry-1"),
            baseRevision,
            metadata: "ciphertext",
          }),
        ],
      });

    await commit(testId("mutation-1"), 0);
    const stale = await commit(testId("mutation-2"), 0);

    expect(stale.results).toMatchObject([
      {
        status: "rejected",
        mutationId: testId("mutation-2"),
        code: "stale_revision",
        expectedBaseRevision: 1,
        receivedBaseRevision: 0,
      },
    ]);
  });

  it("replays an already-applied mutation id idempotently", async () => {
    const { commitV3, sealBlock } = await createSqliteCoordinator();
    const session = testSession();
    const message = {
      mutations: [
        sealBlock(session, {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          baseRevision: 0,
          metadata: "ciphertext",
        }),
      ],
    };

    const first = await commitV3(session, message);
    const replay = await commitV3(session, message);

    expect(replay.results).toEqual(first.results);
  });

  it("advances only for new writes in a batch with a replay and a rejection", async () => {
    const { commitV3, sealBlock, cursorStore, historyStore, unitOfWork } =
      await createSqliteCoordinator();
    const session = testSession();
    const blobId = testId("mixed-batch-blob");
    unitOfWork.run(({ blobs, entries, state }) => {
      blobs.persistStage(blobId, { sizeBytes: 16, now: 100, deleteAfter: 200 });
      blobs.updateState(blobId, "live", null);
      entries.upsertEntry({
        entryId: testId("existing"),
        revision: 1,
        blobId,
        encryptedMetadata: envelope("v0"),
        deleted: false,
        updatedSeq: 1,
        updatedAt: 100,
        updatedByUserId: session.userId,
        updatedByLocalVaultId: session.localVaultId,
        lastMutationId: testId("seed"),
      });
      state.saveCommit(1, 100);
    });
    const original = {
      entryId: testId("existing"),
      mutationId: testId("original"),
      baseRevision: 1,
      op: "upsert" as const,
      contentRef: { rootKind: "whole" as const, rootId: blobId },
      encryptedMetadata: envelope("v1"),
    };
    await commitV3(session, { mutations: [original] });
    const update = {
      ...original,
      mutationId: testId("update"),
      baseRevision: 2,
      encryptedMetadata: envelope("v2"),
    };
    const conflict = { ...update, entryId: testId("other") };
    const fresh = sealBlock(session, {
      entryId: testId("other"),
      mutationId: testId("fresh"),
      baseRevision: 0,
      metadata: "v1",
    });
    const stale = { ...original, mutationId: testId("stale") };
    const mixed = await commitV3(session, {
      mutations: [fresh, original, stale, update, conflict],
    });
    expect(mixed.results).toMatchObject([
      { status: "accepted", cursor: 3 },
      { status: "accepted", cursor: 2 },
      { status: "rejected", code: "stale_revision" },
      { status: "accepted", cursor: 4 },
      { status: "rejected", code: "mutation_conflict" },
    ]);
    expect(mixed.cursor).toBe(4);
    expect(mixed.broadcastCursor).toBe(4);

    const replay = await commitV3(session, {
      mutations: [fresh, stale],
    });
    expect(replay.cursor).toBe(3);
    expect(replay.broadcastCursor).toBeNull();
    expect(cursorStore.currentCursor()).toBe(4);
    expect(historyStore.listEntryVersions(testId("existing"), null, 0, 10)).toMatchObject([
      { sourceRevision: 2, encryptedMetadata: envelope("v1") },
    ]);
    expect(historyStore.listEntryVersions(testId("other"), null, 0, 10)).toEqual([]);
  });

  it("commits accepted mutations in a batch alongside a rejected sibling", async () => {
    const { commitV3, sealBlock, entryStore, cursorStore } = await createSqliteCoordinator();
    const session = testSession();

    const result = await commitV3(session, {
      mutations: [
        sealBlock(session, {
          mutationId: testId("mutation-ok"),
          entryId: testId("entry-1"),
          baseRevision: 0,
          metadata: "ciphertext-a",
        }),
        {
          mutationId: testId("mutation-bad-transfer"),
          entryId: testId("entry-2"),
          op: "upsert",
          baseRevision: 0,
          transferId: testId("missing-transfer"),
          contentRef: { rootKind: "block", rootId: testId("unstaged-blob") },
          encryptedMetadata: envelope("ciphertext-b"),
        },
      ],
    });

    expect(result.results).toMatchObject([
      { status: "accepted", mutationId: testId("mutation-ok"), entryId: testId("entry-1") },
      {
        status: "rejected",
        mutationId: testId("mutation-bad-transfer"),
        code: "invalid_upload",
      },
    ]);
    expect(entryStore.readEntry(testId("entry-1"))).toMatchObject({ revision: 1 });
    expect(entryStore.readEntry(testId("entry-2"))).toBeNull();
    expect(cursorStore.currentCursor()).toBe(1);
  });

  it("accepts exactly one of several concurrent commits racing the same base revision", async () => {
    const { commitV3, sealBlock, entryStore, cursorStore } = await createSqliteCoordinator();
    const session = testSession();
    const mutations = Array.from({ length: 5 }, (_, index) =>
      sealBlock(session, {
        mutationId: testId(`mutation-race-${index}`),
        entryId: testId("entry-1"),
        baseRevision: 0,
        metadata: `ciphertext-${index}`,
      }),
    );

    // Each commit's DB work runs inside a single synchronous
    // bun:sqlite transaction with no `await` in the middle, so
    // Promise.all here can't actually interleave two commits' reads and
    // writes - this pins that invariant. If a future change threads an
    // `await` into the transaction body, this test starts failing instead
    // of silently double-accepting a stale base revision.
    const attempts = await Promise.all(
      mutations.map((mutation) => commitV3(session, { mutations: [mutation] })),
    );

    const results = attempts.map((attempt) => attempt.results[0]);
    expect(results.filter((result) => result.status === "accepted")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(4);
    expect(
      results
        .filter((result) => result.status === "rejected")
        .every((result) => result.code === "stale_revision"),
    ).toBe(true);
    expect(entryStore.readEntry(testId("entry-1"))).toMatchObject({ revision: 1 });
    expect(cursorStore.currentCursor()).toBe(1);
  });

  it("captures before_restore history for a restore commit", async () => {
    const { commitV3, unitOfWork, historyStore } = await createSqliteCoordinator();
    const session = testSession();
    const blobId = testId("restore-blob");
    unitOfWork.run(({ blobs, entries, state }) => {
      blobs.persistStage(blobId, { sizeBytes: 10, now: 100, deleteAfter: 200 });
      blobs.updateState(blobId, "live", null);
      entries.upsertEntry({
        entryId: testId("entry-1"),
        revision: 1,
        blobId,
        encryptedMetadata: envelope("ciphertext-v1"),
        deleted: false,
        updatedSeq: 1,
        updatedAt: 100,
        updatedByUserId: session.userId,
        updatedByLocalVaultId: session.localVaultId,
        lastMutationId: testId("m1"),
      });
      state.saveCommit(1, 100);
    });
    await commitV3(session, {
      mutations: [
        {
          mutationId: testId("m2"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 1,
          contentRef: { rootKind: "whole", rootId: blobId },
          encryptedMetadata: envelope("ciphertext-v2"),
        },
      ],
    });
    const [autoVersion] = historyStore.listEntryVersions(testId("entry-1"), null, 0, 10);
    await commitV3(session, {
      mutations: [
        {
          mutationId: testId("m3"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 2,
          versionId: autoVersion.versionId,
          contentRef: { rootKind: "whole", rootId: blobId },
          encryptedMetadata: envelope("ciphertext-restored"),
        },
      ],
    });

    const versions = historyStore.listEntryVersions(testId("entry-1"), null, 0, 10);
    expect(versions.map((version) => version.reason)).toEqual(["before_restore", "auto"]);
    expect(versions[0]).toMatchObject({
      sourceRevision: 2,
      encryptedMetadata: envelope("ciphertext-v2"),
    });
  });
});
