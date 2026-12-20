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
  const { engine, objects, upload } = await createTestEngine({ runtime: clock });
  await upload(testId("blob"), 7);
  const mutation = {
    entryId: testId("entry"),
    mutationId: testId("add"),
    op: "upsert" as const,
    baseRevision: 0,
    blobId: testId("blob"),
    encryptedMetadata: "add",
  };
  await engine.entries.commit(author, { mutations: [mutation] });
  await engine.entries.commit(author, {
    mutations: [
      { ...mutation, mutationId: testId("del"), op: "delete", baseRevision: 1, blobId: null },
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
  const { engine, clock, sqlite, upload, limit, objects } = await createGcFixture();
  await limit(5);
  await upload(testId("shared"), 5);
  const firstExpiry = clock.now() + 86_400_000;
  for (const entryId of [testId("first"), testId("second")]) {
    const entry = { entryId, encryptedMetadata: "meta" };
    await engine.entries.commit(author, {
      mutations: [
        {
          ...entry,
          mutationId: testId("add"),
          op: "upsert",
          baseRevision: 0,
          blobId: testId("shared"),
        },
        { ...entry, mutationId: testId("remove"), op: "delete", baseRevision: 1, blobId: null },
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
  expect(await engine.blobs.canRead(author.vaultId, testId("shared"))).toBe(true);
  clock.advanceTo(firstExpiry);
  await upload(testId("replacement"), 5);
  expect([...objects]).toEqual([testBlobKey("replacement")]);
});

async function deletedNote() {
  const clock = createTestRuntime();
  const expiry = clock.now() + 86_400_000;
  const fixture = await createTestEngine({ runtime: clock });
  await fixture.upload(testId("history"), 7);
  const note = { entryId: testId("note"), encryptedMetadata: "note" };
  await fixture.engine.entries.commit(author, {
    mutations: [
      {
        ...note,
        op: "upsert",
        mutationId: testId("add"),
        baseRevision: 0,
        blobId: testId("history"),
      },
      { ...note, op: "delete", mutationId: testId("del"), baseRevision: 1, blobId: null },
    ],
  });
  // Put the candidate aside until its original retention deadline.
  clock.advanceTo(30_100);
  await fixture.engine.maintenance.run();
  const purge = () =>
    fixture.engine.entries.purge(author, { entries: [{ entryId: testId("note"), revision: 2 }] });
  return { ...fixture, clock, purge, expiry };
}

it("cancels retirement on reuse and keeps the new reference through a purge and the old expiry", async () => {
  const { engine, clock, sqlite, objects, purge, upload, expiry } = await deletedNote();
  const id = testId("history");
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({
    state: "pending_delete",
    deleteAfter: expiry,
  });
  const copy = { entryId: testId("copy"), op: "upsert" as const, encryptedMetadata: "copy" };
  await expect(
    engine.entries.commit(author, {
      mutations: [{ ...copy, mutationId: testId("reuse"), baseRevision: 0, blobId: id }],
    }),
  ).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({ state: "live", deleteAfter: null });
  await expect(purge()).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({ state: "live", deleteAfter: null });
  clock.advanceTo(expiry);
  await engine.blobs.runGc();
  expect([...objects]).toEqual([testBlobKey("history")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);

  await upload(testId("replacement"), 3);
  await expect(
    engine.entries.commit(author, {
      mutations: [
        { ...copy, mutationId: testId("edit"), baseRevision: 1, blobId: testId("replacement") },
      ],
    }),
  ).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(sqlite.blobStore.readBlob(id)).toMatchObject({
    state: "pending_delete",
    deleteAfter: clock.now(),
  });
  await engine.blobs.runGc();
  expect([...objects]).toEqual([testBlobKey("replacement")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(3);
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
  const { engine, purge, objects, upload, sqlite } = await deletedNote();
  expect(await engine.blobs.canRead(author.vaultId, testId("history"))).toBe(true);
  await purge();
  const copy = () =>
    engine.entries.commit(author, {
      mutations: [
        {
          entryId: testId("copy"),
          op: "upsert",
          mutationId: testId("copy"),
          baseRevision: 0,
          blobId: testId("history"),
          encryptedMetadata: "copy",
        },
      ],
    });
  expect(await engine.blobs.canRead(author.vaultId, testId("history"))).toBe(false);
  await expect(copy()).resolves.toMatchObject({
    results: [{ status: "rejected", code: "blob_not_found" }],
  });
  expect(objects.has(testBlobKey("history"))).toBe(true);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
  await expect(upload(testId("history"), 7)).rejects.toMatchObject({ code: "blob_already_live" });
  await engine.blobs.runGc();
  expect(objects.has(testBlobKey("history"))).toBe(false);
  expect(sqlite.blobStore.readBlob(testId("history"))).toBeNull();
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
  expect(await engine.blobs.canRead(author.vaultId, testId("history"))).toBe(false);
  await upload(testId("history"), 7);
  expect(await engine.blobs.canRead(author.vaultId, testId("history"))).toBe(true);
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
  const { engine, purge, objects, upload, blobStorage } = await deletedNote();
  await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 7 });
  await purge();
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  await upload(testId("new"), 7);
  expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("history")]);
  expect([...objects]).toEqual([testBlobKey("new")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("blocks an expired reference before the maintenance alarm removes its row", async () => {
  const { engine, clock, objects, expiry } = await deletedNote();
  clock.advanceTo(expiry);
  expect(await engine.blobs.canRead(author.vaultId, testId("history"))).toBe(false);
  const result = await engine.entries.commit(author, {
    mutations: [
      {
        entryId: testId("copy"),
        op: "upsert",
        mutationId: testId("copy"),
        baseRevision: 0,
        blobId: testId("history"),
        encryptedMetadata: "meta",
      },
    ],
  });
  expect(result.results).toMatchObject([{ status: "rejected", code: "blob_not_found" }]);
  expect(objects.has(testBlobKey("history"))).toBe(true);
});

it("rechecks a commit that started before the last history reference was purged", async () => {
  const { engine, purge, holdNextPreflight } = await deletedNote();
  const preflight = holdNextPreflight();
  const copy = engine.entries.commit(author, {
    mutations: [
      {
        entryId: testId("copy"),
        op: "upsert",
        mutationId: testId("copy"),
        baseRevision: 0,
        blobId: testId("history"),
        encryptedMetadata: "copy",
      },
    ],
  });
  await preflight.started;
  await purge();
  preflight.release();
  await expect(copy).resolves.toMatchObject({
    results: [{ status: "rejected", code: "blob_not_found" }],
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
  const { engine, upload, objects } = await createTestEngine();
  await upload(testId("blob"), 7);
  const entry = { entryId: testId("note"), encryptedMetadata: "note" };
  await engine.entries.commit(author, {
    mutations: [
      {
        ...entry,
        op: "upsert",
        mutationId: testId("add"),
        baseRevision: 0,
        blobId: testId("blob"),
      },
      { ...entry, op: "delete", mutationId: testId("delete"), baseRevision: 1, blobId: null },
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
