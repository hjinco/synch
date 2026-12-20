import { testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoordinatorBlobStore } from "./blob-store";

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
    const { commitEntries, entryStore } = await createSqliteCoordinator();
    const session = testSession();

    const result = await commitEntries(session, {
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext-a",
        },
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
      encryptedMetadata: "ciphertext-a",
      deleted: false,
    });
  });

  it("rejects duplicate mutation ids within the same batch", async () => {
    const { commitEntries } = await createSqliteCoordinator();
    const session = testSession();

    const result = await commitEntries(session, {
      mutations: [
        {
          mutationId: testId("dup"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "a",
        },
        {
          mutationId: testId("dup"),
          entryId: testId("entry-2"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "b",
        },
      ],
    });

    expect(result.results).toMatchObject([
      { status: "accepted", mutationId: testId("dup") },
      { status: "rejected", mutationId: testId("dup"), code: "duplicate_mutation_id" },
    ]);
  });

  it("rejects a stale base revision", async () => {
    const { commitEntries } = await createSqliteCoordinator();
    const session = testSession();
    const commit = (mutationId: string, baseRevision: number) =>
      commitEntries(session, {
        mutations: [
          {
            mutationId,
            entryId: testId("entry-1"),
            op: "upsert",
            baseRevision,
            blobId: null,
            encryptedMetadata: "ciphertext",
          },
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
    const { commitEntries } = await createSqliteCoordinator();
    const session = testSession();
    const message = {
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          op: "upsert" as const,
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext",
        },
      ],
    };

    const first = await commitEntries(session, message);
    const replay = await commitEntries(session, message);

    expect(replay.results).toEqual(first.results);
  });

  it("advances only for new writes in a batch with a replay and a rejection", async () => {
    const { commitEntries, cursorStore, historyStore, blobStore } = await createSqliteCoordinator();
    const session = testSession();
    const blobId = testId("mixed-batch-blob");
    const now = Date.now();
    blobStore.persistStage(blobId, { sizeBytes: 16, now, deleteAfter: now + 60_000 });
    const original = {
      entryId: testId("existing"),
      mutationId: testId("original"),
      baseRevision: 0,
      op: "upsert" as const,
      blobId,
      encryptedMetadata: "v1",
    };
    await commitEntries(session, { mutations: [original] });
    const update = {
      ...original,
      mutationId: testId("update"),
      baseRevision: 1,
      encryptedMetadata: "v2",
    };
    const fresh = { ...original, mutationId: testId("fresh"), entryId: testId("other") };
    const stale = { ...original, mutationId: testId("stale") };
    using blobReads = vi.spyOn(CoordinatorBlobStore.prototype, "readBlob");
    const mixed = await commitEntries(session, {
      mutations: [fresh, original, stale, update, update],
    });
    expect(mixed.results).toMatchObject([
      { status: "accepted", cursor: 2 },
      { status: "accepted", cursor: 1 },
      { status: "rejected", code: "stale_revision" },
      { status: "accepted", cursor: 3 },
      { status: "rejected", code: "duplicate_mutation_id" },
    ]);
    expect(blobReads).toHaveBeenCalledExactlyOnceWith(blobId);
    expect(mixed.cursor).toBe(3);
    expect(mixed.broadcastCursor).toBe(3);

    blobReads.mockClear();
    const replay = await commitEntries(session, {
      mutations: [fresh, stale],
    });
    expect(blobReads).not.toHaveBeenCalled();
    expect(replay.cursor).toBe(2);
    expect(replay.broadcastCursor).toBeNull();
    expect(cursorStore.currentCursor()).toBe(3);
    expect(historyStore.listEntryVersions(testId("existing"), null, 0, 10)).toMatchObject([
      { sourceRevision: 2, encryptedMetadata: "v2" },
    ]);
    expect(historyStore.listEntryVersions(testId("other"), null, 0, 10)).toEqual([]);
  });

  it("commits accepted mutations in a batch alongside a rejected sibling", async () => {
    const { commitEntries, entryStore, cursorStore } = await createSqliteCoordinator();
    const session = testSession();

    const result = await commitEntries(session, {
      mutations: [
        {
          mutationId: testId("mutation-ok"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext-a",
        },
        {
          mutationId: testId("mutation-bad-blob"),
          entryId: testId("entry-2"),
          op: "upsert",
          baseRevision: 0,
          blobId: testId("unstaged-blob"),
          encryptedMetadata: "ciphertext-b",
        },
      ],
    });

    expect(result.results).toMatchObject([
      { status: "accepted", mutationId: testId("mutation-ok"), entryId: testId("entry-1") },
      {
        status: "rejected",
        mutationId: testId("mutation-bad-blob"),
        code: "blob_not_staged",
      },
    ]);
    expect(entryStore.readEntry(testId("entry-1"))).toMatchObject({ revision: 1 });
    expect(entryStore.readEntry(testId("entry-2"))).toBeNull();
    expect(cursorStore.currentCursor()).toBe(1);
  });

  it("accepts exactly one of several concurrent commits racing the same base revision", async () => {
    const { commitEntries, entryStore, cursorStore } = await createSqliteCoordinator();
    const session = testSession();

    // Each commit's DB work runs inside a single synchronous
    // bun:sqlite transaction with no `await` in the middle, so
    // Promise.all here can't actually interleave two commits' reads and
    // writes - this pins that invariant. If a future change threads an
    // `await` into the transaction body, this test starts failing instead
    // of silently double-accepting a stale base revision.
    const attempts = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        commitEntries(session, {
          mutations: [
            {
              mutationId: testId(`mutation-race-${index}`),
              entryId: testId("entry-1"),
              op: "upsert",
              baseRevision: 0,
              blobId: null,
              encryptedMetadata: `ciphertext-${index}`,
            },
          ],
        }),
      ),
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
    const { commitEntries, historyStore } = await createSqliteCoordinator();
    const session = testSession();

    await commitEntries(session, {
      mutations: [
        {
          mutationId: testId("m1"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext-v1",
        },
      ],
    });
    await commitEntries(
      session,
      {
        mutations: [
          {
            mutationId: testId("m2"),
            entryId: testId("entry-1"),
            op: "upsert",
            baseRevision: 1,
            blobId: null,
            encryptedMetadata: "ciphertext-v2",
          },
        ],
      },
      "restore",
    );

    const versions = historyStore.listEntryVersions(testId("entry-1"), null, 0, 10);
    expect(versions.map((version) => version.reason)).toEqual(["before_restore"]);
    expect(versions[0]).toMatchObject({
      sourceRevision: 1,
      encryptedMetadata: "ciphertext-v1",
    });
  });
});
