import { testId } from "../../../../../test/helpers/uuid";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import type { RestoreInput } from "../../domain/replication/types";

afterEach(closeAllTestSqliteCoordinators);

async function historyFixture(runtime = createTestRuntime()) {
  const { engine, upload, objects } = await createTestEngine({ runtime });
  const { entries } = engine;
  const entryId = testId("entry");
  const list = () =>
    entries.listStates(author, { sinceCursor: 0, targetCursor: null, after: null, limit: 10 });
  const history = async () =>
    (await entries.listVersions(author, { entryId, before: null, limit: 10 })).versions;
  await upload(testId("blob"), 10);
  for (const [baseRevision, encryptedMetadata] of ["created", "sampled", "current"].entries()) {
    await entries.commit(author, {
      mutations: [
        {
          entryId,
          baseRevision,
          encryptedMetadata,
          mutationId: testId(encryptedMetadata),
          op: "upsert",
          blobId: testId("blob"),
        },
      ],
    });
  }
  const target = (await history()).find((version) => version.sourceRevision === 2);
  if (!target) throw new Error("missing sampled version");
  const restore: RestoreInput = {
    entryId,
    baseRevision: 3,
    versionId: target.versionId,
    op: "upsert",
    blobId: testId("blob"),
    encryptedMetadata: "client-reencrypted",
  };
  return { engine, entries, list, history, restore, objects };
}

it("rejects oversized replacement metadata without changing the restored entry or history", async () => {
  const { entries, history, restore } = await historyFixture();
  const before = await history();
  expect(
    await entries.restore(author, {
      restores: [{ ...restore, encryptedMetadata: "x".repeat(8193) }],
    }),
  ).toMatchObject({
    cursor: 3,
    broadcastCursor: null,
    results: [{ status: "rejected", code: "metadata_too_large" }],
  });
  expect(await history()).toEqual(before);
});

it("checks a shared object once and reports missing objects separately from missing rows", async () => {
  const { engine, sqlite, upload, objects, blobStorage } = await createTestEngine();
  await upload(testId("shared"), 10);
  sqlite.unitOfWork.run((stores) => {
    stores.blobs.persistStage(testId("missing"), {
      sizeBytes: 20,
      now: 100,
      deleteAfter: 100 + 60_000,
    });
    stores.state.adjustStorageUsedBytes(20);
  });
  objects.add(`${author.vaultId}/${testId("untracked")}`);
  using exists = vi.spyOn(blobStorage, "exists");
  const result = await engine.entries.commit(author, {
    mutations: [testId("shared"), testId("missing"), testId("untracked"), testId("shared")].map(
      (blobId, index) => ({
        entryId: testId(`e${index}`),
        mutationId: testId(`m${index}`),
        op: "upsert",
        baseRevision: 0,
        blobId,
        encryptedMetadata: "sealed",
      }),
    ),
  });
  expect(exists).toHaveBeenCalledTimes(3);
  expect(result.results).toMatchObject([
    { status: "accepted", cursor: 1 },
    { status: "rejected", code: "blob_not_found" },
    { status: "rejected", code: "blob_not_staged" },
    { status: "accepted", cursor: 2 },
  ]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(30);
});

it("allocates IDs only for prepared restores and leaves history intact when an object is missing", async () => {
  const runtime = createTestRuntime();
  using newId = vi.spyOn(runtime, "newId");
  const { entries, history, restore, objects, list } = await historyFixture(runtime);
  const before = await history();
  newId.mockClear();
  objects.delete(`${author.vaultId}/${restore.blobId}`);
  await expect(
    entries.restore(author, { restores: [{ ...restore, baseRevision: 2 }, restore] }),
  ).resolves.toMatchObject({
    cursor: 3,
    broadcastCursor: null,
    results: [
      { status: "rejected", code: "stale_revision" },
      { status: "rejected", code: "blob_not_found" },
    ],
  });
  expect(newId).toHaveBeenCalledTimes(1);
  expect(await history()).toEqual(before);
  expect((await list()).entries[0]?.revision).toBe(3);
});

it("restores eligible items, keeps the previous ciphertext in history and reports rejected siblings", async () => {
  const { entries, list, history, restore } = await historyFixture();
  const result = await entries.restore(author, {
    restores: [
      { ...restore, baseRevision: 1 },
      restore,
      { ...restore, op: "delete", blobId: null },
      // Both requests were prepared at revision 3. Only the first can apply.
      restore,
    ],
  });
  expect(result).toMatchObject({
    cursor: 4,
    broadcastCursor: 4,
    results: [
      {
        status: "rejected",
        code: "stale_revision",
        expectedBaseRevision: 3,
        receivedBaseRevision: 1,
      },
      {
        status: "accepted",
        restoredFromVersionId: restore.versionId,
        restoredFromRevision: 2,
        cursor: 4,
        revision: 4,
      },
      { status: "rejected", code: "version_mismatch" },
      {
        status: "rejected",
        code: "stale_revision",
        expectedBaseRevision: 4,
        receivedBaseRevision: 3,
      },
    ],
  });
  expect((await list()).entries).toMatchObject([
    { revision: 4, blobId: testId("blob"), encryptedMetadata: "client-reencrypted" },
  ]);
  expect((await history()).filter((version) => version.reason === "before_restore")).toMatchObject([
    { sourceRevision: 3, encryptedMetadata: "current" },
  ]);
});

it("keeps deleted history when a paused vault rejects purge", async () => {
  const { engine, entries, history, restore, list } = await historyFixture();
  await entries.commit(author, {
    mutations: [
      {
        entryId: restore.entryId,
        baseRevision: 3,
        mutationId: testId("delete"),
        op: "delete",
        blobId: null,
        encryptedMetadata: "deleted",
      },
    ],
  });
  const before = await history();
  engine.vault.setSyncPause(author.vaultId, "stop");
  await expect(
    entries.purge(author, { entries: [{ entryId: restore.entryId, revision: 4 }] }),
  ).rejects.toMatchObject({ code: "sync_paused" });
  await expect(history()).rejects.toMatchObject({ code: "sync_paused" });
  await expect(list()).rejects.toMatchObject({ code: "sync_paused" });
  await expect(entries.restore(author, { restores: [restore] })).rejects.toMatchObject({
    code: "sync_paused",
  });
  engine.vault.setSyncPause(author.vaultId, null);
  expect(await history()).toEqual(before);
});

it("stops listing and restoring a version exactly at its persisted expiry", async () => {
  const runtime = createTestRuntime(100);
  const { entries, history, restore, list } = await historyFixture(runtime);
  runtime.advanceTo(100 + 86_400_000 - 1);
  expect((await history()).map((version) => version.versionId)).toContain(restore.versionId);
  runtime.advanceTo(100 + 86_400_000);
  expect(await history()).toEqual([]);
  await expect(entries.restore(author, { restores: [restore] })).resolves.toMatchObject({
    cursor: 3,
    broadcastCursor: null,
    results: [{ status: "rejected", code: "not_found" }],
  });
  expect((await list()).entries[0]?.revision).toBe(3);
});

it.each([
  [1000, "short", 1000],
  [2000, "short", 2000],
  [2000, "x".repeat(2200), 500],
] as const)(
  "paginates unfiltered continuations without skipping encrypted entries (case %#)",
  async (limit, encryptedMetadata, expected) => {
    const { engine, upload } = await createTestEngine();
    const blobId = testId("shared");
    await upload(blobId, 10);
    const ids = Array.from({ length: limit + 102 }, (_, i) => testId(`entry-${i}`));
    for (let i = 0; i < ids.length; i += 100) {
      await engine.entries.commit(author, {
        mutations: ids.slice(i, i + 100).map((entryId) => ({
          entryId,
          mutationId: testId(`create-${entryId}`),
          op: "upsert",
          baseRevision: 0,
          blobId,
          encryptedMetadata,
        })),
      });
    }
    const first = await engine.entries.listStates(author, {
      sinceCursor: 0,
      after: null,
      limit: 100,
      targetCursor: null,
    });
    const received = [...first.entries];
    let after = first.nextAfter;
    while (after) {
      const page = await engine.entries.listStates(author, {
        sinceCursor: 0,
        after,
        limit,
        targetCursor: first.targetCursor,
      });
      expect(page.entries).toHaveLength(Math.min(expected, ids.length - received.length));
      received.push(...page.entries);
      after = page.nextAfter;
    }
    expect(received.map((row) => row.entryId)).toEqual(ids);
  },
);
