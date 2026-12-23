import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import {
  closeAllTestSqliteCoordinators,
  DEFAULT_TEST_LIMITS,
} from "../../../../../test/helpers/sqlite-coordinator";
import {
  author,
  createGcFixture,
  createTestEngine,
} from "../../../../../test/helpers/vault-engine";
import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";

afterEach(() => {
  vi.restoreAllMocks();
  closeAllTestSqliteCoordinators();
});

it("keeps ciphertext referenced only by unexpired history, then collects it after expiry", async () => {
  const clock = createTestRuntime();
  const { engine, sqlite, objects, upload } = await createTestEngine({ runtime: clock });
  await upload(testId("blob"), 7);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("blob"), "live", null);
    entries.upsertEntry({
      entryId: testId("entry"),
      revision: 1,
      blobId: testId("blob"),
      encryptedMetadata: "add",
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("add"),
    });
    state.saveCommit(1, clock.now());
  });
  await engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("entry"),
        mutationId: testId("del"),
        op: "delete",
        baseRevision: 1,
        contentRef: null,
        encryptedMetadata: envelope("add"),
      },
    ],
  });
  const expiry = await engine.blobs.runGc();
  expect(expiry).toBe(100 + 86_400_000);
  expect([...objects]).toEqual([testBlobKey("blob")]);
  clock.advanceTo(100 + 86_400_000);
  await engine.blobs.runGc();
  expect(objects.size).toBe(0);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("reclaims a shared blob when the remaining history expires after purging the later version", async () => {
  const { engine, clock, sqlite, upload, reserveV3, limit, objects } = await createGcFixture();
  await limit(32);
  await upload(testId("shared"), 32);
  const firstExpiry = clock.now() + 86_400_000;
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("shared"), "live", null);
    for (const [index, entryId] of [testId("first"), testId("second")].entries()) {
      entries.upsertEntry({
        entryId,
        revision: 1,
        blobId: testId("shared"),
        encryptedMetadata: "meta",
        deleted: false,
        updatedSeq: index + 1,
        updatedAt: clock.now(),
        updatedByUserId: author.userId,
        updatedByLocalVaultId: author.localVaultId,
        lastMutationId: testId(`add-${index}`),
      });
    }
    state.saveCommit(2, clock.now());
  });
  for (const entryId of [testId("first"), testId("second")]) {
    await engine.entries.commitV3(author, {
      mutations: [
        {
          entryId,
          mutationId: testId("remove-" + entryId),
          op: "delete",
          baseRevision: 1,
          contentRef: null,
          encryptedMetadata: envelope("meta"),
        },
      ],
    });
    clock.advanceTo(clock.now() + 60_000);
  }
  await engine.maintenance.run();
  expect(sqlite.blobStore.readBlob(testId("shared"))?.deleteAfter).toBe(firstExpiry + 60_000);
  await engine.entries.purge(author, { entries: [{ entryId: testId("second"), revision: 2 }] });
  expect(sqlite.blobStore.readBlob(testId("shared"))?.deleteAfter).toBe(firstExpiry);
  clock.advanceTo(firstExpiry - 1);
  await engine.maintenance.run();
  expect(objects.has(testBlobKey("shared"))).toBe(true);
  clock.advanceTo(firstExpiry);
  const replacement = await reserveV3(testId("replacement"), 32);
  expect([...objects]).toEqual([
    `${author.vaultId}/v3/blocks/${testId("replacement")}/${replacement.rootGeneration}`,
  ]);
});

async function deletedNote(size = 7) {
  const clock = createTestRuntime();
  const expiry = clock.now() + 86_400_000;
  const fixture = await createTestEngine({ runtime: clock });
  await fixture.upload(testId("history"), size);
  fixture.sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("history"), "live", null);
    entries.upsertEntry({
      entryId: testId("note"),
      revision: 1,
      blobId: testId("history"),
      encryptedMetadata: "note",
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("add"),
    });
    state.saveCommit(1, clock.now());
  });
  await fixture.engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("note"),
        op: "delete",
        mutationId: testId("del"),
        baseRevision: 1,
        contentRef: null,
        encryptedMetadata: envelope("note"),
      },
    ],
  });
  const [version] = fixture.sqlite.historyStore.listEntryVersions(testId("note"), null, 0, 10);
  // Put the candidate aside until its original retention deadline.
  clock.advanceTo(30_100);
  await fixture.engine.maintenance.run();
  const purge = () =>
    fixture.engine.entries.purge(author, { entries: [{ entryId: testId("note"), revision: 2 }] });
  return { ...fixture, clock, purge, expiry, versionId: version.versionId };
}

it("cancels retirement on restore and keeps the revived reference past the old expiry", async () => {
  const { engine, clock, sqlite, objects, expiry, versionId } = await deletedNote();
  const id = testId("history");
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({
    state: "pending_delete",
    deleteAfter: expiry,
  });
  await expect(
    engine.entries.commitV3(author, {
      mutations: [
        {
          entryId: testId("note"),
          op: "upsert",
          mutationId: testId("reuse"),
          baseRevision: 2,
          versionId,
          contentRef: { rootKind: "whole", rootId: id },
          encryptedMetadata: envelope("restored"),
        },
      ],
    }),
  ).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({ state: "live", deleteAfter: null });
  clock.advanceTo(expiry);
  await engine.blobs.runGc();
  expect([...objects]).toEqual([testBlobKey("history")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);

  await expect(
    engine.entries.commitV3(author, {
      mutations: [
        {
          entryId: testId("note"),
          op: "delete",
          mutationId: testId("remove-again"),
          baseRevision: 3,
          contentRef: null,
          encryptedMetadata: envelope("deleted"),
        },
      ],
    }),
  ).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  await expect(
    engine.entries.purge(author, { entries: [{ entryId: testId("note"), revision: 4 }] }),
  ).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({
    state: "pending_delete",
    deleteAfter: clock.now(),
  });
  await engine.blobs.runGc();
  expect([...objects]).toEqual([]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it.each(["repair", "gc"] as const)(
  "protects a stale stage with only a history reference during %s",
  async (mode) => {
    const { engine, clock, sqlite, objects, expiry } = await deletedNote();
    const id = testId("history");
    // Simulate a damaged staging row whose only surviving reference is a retained version.
    sqlite.blobStore.updateState(id, "staged", clock.now());
    clock.advanceTo(clock.now() + STAGED_BLOB_STALE_MS);
    if (mode === "repair") {
      await expect(engine.vault.repair(author.vaultId)).resolves.toMatchObject({
        issue: "referenced_staged_blob",
        deletedStagedBlobCount: 0,
      });
    } else {
      await engine.blobs.runGc();
    }
    expect(sqlite.blobStore.readBlob(id)).toMatchObject({ state: "staged", deleteAfter: expiry });
    expect([...objects]).toEqual([testBlobKey("history")]);
    expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
    clock.advanceTo(expiry);
    await engine.blobs.runGc();
    expect(objects.size).toBe(0);
    expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
  },
);

it("blocks access to purged history until its object is removed and a new upload is staged", async () => {
  const { engine, purge, objects, upload, sqlite, versionId } = await deletedNote();
  await purge();
  const restore = () =>
    engine.entries.commitV3(author, {
      mutations: [
        {
          entryId: testId("note"),
          op: "upsert",
          mutationId: testId("copy"),
          baseRevision: 2,
          versionId,
          contentRef: { rootKind: "whole", rootId: testId("history") },
          encryptedMetadata: envelope("copy"),
        },
      ],
    });
  await expect(restore()).resolves.toMatchObject({
    results: [{ status: "rejected", code: "not_found" }],
  });
  expect(objects.has(testBlobKey("history"))).toBe(true);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
  await engine.blobs.runGc();
  expect(objects.has(testBlobKey("history"))).toBe(false);
  expect(sqlite.blobStore.readBlob(testId("history"))).toBeNull();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
  await upload(testId("history"), 7);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("persists an earlier deadline and leaves physical deletion to idle GC", async () => {
  const { clock, engine, purge, objects, sqlite, alarm, blobStorage } = await deletedNote();
  await expect(purge()).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  expect(objects.has(testBlobKey("history"))).toBe(true);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
  expect(sqlite.blobStore.readBlob(testId("history"))?.deleteAfter).toBe(clock.now());
  const due = clock.now() + 30_000;
  expect(alarm.getAlarm()).toBeLessThanOrEqual(due);
  clock.advanceTo(due);
  await engine.maintenance.run();
  expect(objects.size).toBe(0);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("reclaims a purged file under quota pressure before the idle deadline", async () => {
  const { engine, purge, objects, reserveV3, blobStorage } = await deletedNote(32);
  await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 32 });
  await purge();
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  const created = await reserveV3(testId("new"), 32);
  expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("history")]);
  expect([...objects]).toEqual([
    `${author.vaultId}/v3/blocks/${testId("new")}/${created.rootGeneration}`,
  ]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(32);
});

it("blocks an expired reference before the maintenance alarm removes its row", async () => {
  const { engine, clock, objects, expiry, versionId } = await deletedNote();
  clock.advanceTo(expiry);
  const result = await engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("note"),
        op: "upsert",
        mutationId: testId("copy"),
        baseRevision: 2,
        versionId,
        contentRef: { rootKind: "whole", rootId: testId("history") },
        encryptedMetadata: envelope("meta"),
      },
    ],
  });
  expect(result.results).toMatchObject([{ status: "rejected", code: "not_found" }]);
  expect(objects.has(testBlobKey("history"))).toBe(true);
});

it("rechecks a commit that started before the last history reference was purged", async () => {
  const { engine, purge, holdNextPreflight, versionId } = await deletedNote();
  const preflight = holdNextPreflight();
  const restore = engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("note"),
        op: "upsert",
        mutationId: testId("copy"),
        baseRevision: 2,
        versionId,
        contentRef: { rootKind: "whole", rootId: testId("history") },
        encryptedMetadata: envelope("copy"),
      },
    ],
  });
  await preflight.started;
  await purge();
  preflight.release();
  await expect(restore).resolves.toMatchObject({
    results: [{ status: "rejected", code: "not_found" }],
  });
  await engine.blobs.runGc();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("rolls back history deletion when the GC deadline cannot be saved", async () => {
  const { engine, purge, sqlite, objects } = await deletedNote();
  sqlite.handle.exec(`CREATE TRIGGER fail_deadline BEFORE INSERT ON maintenance_jobs
		WHEN NEW.key = 'blob_gc' BEGIN SELECT RAISE(ABORT, 'deadline unavailable'); END`);
  await expect(purge()).rejects.toThrow("deadline unavailable");
  expect(sqlite.unitOfWork.stores.versions.hasRestorableHistory(testId("note"), 30_100)).toBe(true);
  expect(sqlite.blobStore.readBlob(testId("history"))?.deleteAfter).toBeGreaterThan(30_100);
  expect(objects.has(testBlobKey("history"))).toBe(true);
  sqlite.handle.exec("DROP TRIGGER fail_deadline");
  await expect(purge()).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  await engine.blobs.runGc();
  expect(objects.size).toBe(0);
});

it("purges long history with no storage calls and deletes its objects in bounded batches", async () => {
  const runtime = createTestRuntime();
  const now = runtime.now();
  const { engine, sqlite, objects, blobStorage } = await createTestEngine({ runtime });
  const count = GC_BATCH_SIZE + 1;
  sqlite.unitOfWork.run((stores) => {
    stores.entries.upsertEntry({
      entryId: testId("note"),
      revision: count + 1,
      deleted: true,
      blobId: null,
      encryptedMetadata: "",
      updatedSeq: count + 1,
      updatedAt: now,
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("delete"),
    });
    for (let revision = 1; revision <= count; revision++) {
      const blobId = testId(`blob-${revision}`);
      objects.add(`${author.vaultId}/${blobId}`);
      stores.blobs.persistStage(blobId, { sizeBytes: 1, now, deleteAfter: now });
      stores.blobs.updateState(blobId, "pending_delete", now);
      stores.versions.insertEntryVersion({
        entryId: testId("note"),
        versionId: testId(`version-${revision}`),
        sourceRevision: revision,
        opType: "upsert",
        blobId,
        encryptedMetadata: "",
        reason: "before_restore",
        bucketStartMs: null,
        createdAt: now,
        expiresAt: now + 1,
        createdByUserId: author.userId,
        createdByLocalVaultId: author.localVaultId,
      });
    }
    stores.state.adjustStorageUsedBytes(count);
  });
  const result = await engine.entries.purge(author, {
    entries: [{ entryId: testId("note"), revision: count + 1 }],
  });

  expect(result.results).toEqual([{ entryId: testId("note"), status: "accepted" }]);
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(count);
  await engine.blobs.runGc();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(1);
  await engine.blobs.runGc();
  expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([
    GC_BATCH_SIZE,
    1,
  ]);
  expect(objects.size).toBe(0);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("rejects a misrouted purge before removing restorable history", async () => {
  const { engine, sqlite, upload, objects } = await createTestEngine();
  await upload(testId("blob"), 7);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("blob"), "live", null);
    entries.upsertEntry({
      entryId: testId("note"),
      revision: 1,
      blobId: testId("blob"),
      encryptedMetadata: "note",
      deleted: false,
      updatedSeq: 1,
      updatedAt: Date.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("add"),
    });
    state.saveCommit(1, Date.now());
  });
  await engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("note"),
        op: "delete",
        mutationId: testId("delete"),
        baseRevision: 1,
        contentRef: null,
        encryptedMetadata: envelope("note"),
      },
    ],
  });
  const input = { entries: [{ entryId: testId("note"), revision: 2 }] };
  await expect(engine.entries.purge({ ...author, vaultId: "other" }, input)).rejects.toMatchObject({
    code: "vault_mismatch",
  });
  expect([...objects]).toEqual([testBlobKey("blob")]);
  expect(await engine.entries.purge(author, input)).toMatchObject({
    results: [{ status: "accepted" }],
  });
  await engine.blobs.runGc();
  expect(objects.size).toBe(0);
});

it("bounds expired history independently of the object count", async () => {
  const { sqlite, engine, clock } = await createGcFixture();
  sqlite.unitOfWork.run((stores) => {
    stores.blobs.persistStage(testId("source"), { sizeBytes: 1, now: 100, deleteAfter: 200 });
    stores.blobs.updateState(testId("source"), "live", null);
    stores.state.adjustStorageUsedBytes(1);
    for (let i = 0; i <= GC_BATCH_SIZE; i++) {
      stores.versions.insertEntryVersion({
        entryId: testId("entry"),
        versionId: testId(String(i)),
        sourceRevision: i + 1,
        opType: "upsert",
        blobId: testId("source"),
        encryptedMetadata: "",
        reason: "before_restore",
        bucketStartMs: null,
        createdAt: 100,
        expiresAt: 110,
        createdByUserId: author.userId,
        createdByLocalVaultId: author.localVaultId,
      });
    }
    stores.maintenance.enqueueEarlier("blob_gc", 110, 100);
  });
  const counts = () => sqlite.handle.exec("SELECT count(*) AS history FROM entry_versions").one();
  clock.advanceTo(30_100);
  await engine.maintenance.run();
  expect(counts()).toEqual({ history: 1 });
  clock.advanceTo(31_100);
  await engine.maintenance.run();
  expect(counts()).toEqual({ history: 0 });
  expect(sqlite.blobStore.readBlob(testId("source"))?.state).toBe("live");
});
