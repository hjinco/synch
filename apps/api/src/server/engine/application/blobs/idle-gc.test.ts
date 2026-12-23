import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { GC_BATCH_SIZE, GC_QUIET_MS } from "../../domain/blobs/gc-policy";
import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";
import { CoordinatorBlobGcQueries } from "../../adapters/sqlite/blob-gc-queries";

afterEach(() => {
  vi.restoreAllMocks();
  closeAllTestSqliteCoordinators();
});

it("keeps postponing cleanup under continuous traffic and yields between pages", async () => {
  const { engine, clock, sqlite, upload, blobStorage, usage } = await createGcFixture();
  for (let i = 0; i <= GC_BATCH_SIZE; i++) await upload(testId("key-" + i), 1);
  for (let n = 0; n < 130; n++) {
    clock.advanceTo(clock.now() + 29_000);
    await engine.entries.listStates(author, {
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 10,
    });
    await engine.maintenance.run();
  }
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
  clock.advanceTo(clock.now() + 30_000);
  await engine.maintenance.run();
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
  expect(usage()).toBe(1);
  const next = sqlite.handle
    .exec<{ due_at: number }>("SELECT due_at FROM maintenance_jobs WHERE key='blob_gc'")
    .one();
  expect(next.due_at).toBeGreaterThan(clock.now());
  clock.advanceTo(next.due_at);
  await engine.maintenance.run();
  expect(usage()).toBe(0);
});

it("does not scan global deadlines at commit and does not starve work behind a pinned prefix", async () => {
  const { engine, sqlite, clock, upload, objects } = await createGcFixture();
  const deadlines = vi.spyOn(CoordinatorBlobGcQueries.prototype, "nextDeadline");
  await upload(testId("live"), 1);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("live"), "live", null);
    entries.upsertEntry({
      entryId: testId("note"),
      revision: 1,
      blobId: testId("live"),
      encryptedMetadata: "abc",
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("seed"),
    });
    state.saveCommit(1, clock.now());
  });
  await engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("note"),
        mutationId: testId("m"),
        op: "upsert",
        baseRevision: 1,
        contentRef: { rootKind: "whole", rootId: testId("live") },
        encryptedMetadata: envelope("abc-renamed"),
      },
    ],
  });
  expect(deadlines).not.toHaveBeenCalled();
  sqlite.unitOfWork.run((stores) => {
    for (let i = 0; i < GC_BATCH_SIZE; i++) {
      const blobId = testId("pinned-" + i);
      stores.blobs.persistStage(blobId, { now: 100, sizeBytes: 1, deleteAfter: 101 });
      stores.blobs.updateState(blobId, "pending_delete", 101);
      stores.versions.insertEntryVersion({
        entryId: blobId,
        versionId: blobId,
        sourceRevision: 1,
        opType: "upsert",
        blobId,
        encryptedMetadata: "",
        reason: "before_restore",
        bucketStartMs: null,
        createdAt: 100,
        expiresAt: 50_000,
        createdByUserId: author.userId,
        createdByLocalVaultId: author.localVaultId,
      });
    }
    stores.state.adjustStorageUsedBytes(GC_BATCH_SIZE);
  });
  await upload(testId("free"), 1);
  clock.advanceTo(30_100);
  await engine.maintenance.run();
  expect(objects.has(testBlobKey("free"))).toBe(true);
  clock.advanceTo(31_100);
  await engine.maintenance.run();
  expect([...objects]).toEqual([testBlobKey("live")]);
  expect(sqlite.blobStore.readBlob(testId("pinned-0"))?.deleteAfter).toBe(50_000);
});

it("postpones scheduled GC after a read without writing a transfer record", async () => {
  const { engine, clock, upload, usage, sqlite } = await createGcFixture();
  await upload(testId("old"), 3);
  clock.advanceTo(30_099);
  const changes = () => sqlite.handle.exec("SELECT total_changes() AS writes").one();
  const before = changes();
  await engine.entries.listStates(author, {
    sinceCursor: 0,
    targetCursor: null,
    after: null,
    limit: 10,
  });
  expect(changes()).toEqual(before);
  clock.advanceTo(30_100);
  await engine.maintenance.run();
  expect(usage()).toBe(3);
  clock.advanceTo(60_099);
  await engine.maintenance.run();
  expect(usage()).toBe(0);
});

it("keeps the next GC deadline across shutdown while a delete is in flight", async () => {
  const { engine, clock, upload, alarm, scheduler, holdNextDeletion, usage } =
    await createGcFixture();
  await upload(testId("first"), 1);
  clock.advanceTo(clock.now() + GC_QUIET_MS);
  const deletion = holdNextDeletion();
  const maintenance = engine.maintenance.run();
  await deletion.started;
  await upload(testId("second"), 2);
  await engine.entries.listStates(author, {
    sinceCursor: 0,
    targetCursor: null,
    after: null,
    limit: 1,
  });
  const shutdown = engine.stopMaintenance();
  deletion.release();
  await Promise.all([maintenance, shutdown]);
  expect(usage()).toBe(2);

  // On restart only the persisted jobs can arm the new process timer.
  alarm.deleteAlarm();
  await scheduler.ensureArmed();
  expect(alarm.getAlarm()).toBe(clock.now() + GC_QUIET_MS);
});

it("collects other overdue objects even when a full page of deletes keeps failing", async () => {
  const { engine, clock, upload, blobStorage, usage, objects } = await createGcFixture();
  for (let i = 0; i < GC_BATCH_SIZE; i++) await upload(testId("failed-" + i), 1);
  clock.advanceTo(200);
  await upload(testId("other"), 5);
  blobStorage.deleteMany.mockImplementation(async (keys) => {
    for (const key of keys) if (key === testBlobKey("other")) objects.delete(key);
    return { failedKeys: keys.filter((key) => key !== testBlobKey("other")) };
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  clock.advanceTo(clock.now() + GC_QUIET_MS);
  await engine.maintenance.run();
  expect(usage()).toBe(GC_BATCH_SIZE + 5);
  clock.advanceTo(clock.now() + maintenanceRetryDelayMs(1));
  await engine.maintenance.run();
  expect(objects.has(testBlobKey("other"))).toBe(false);
  expect(usage()).toBe(GC_BATCH_SIZE);
  expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([
    GC_BATCH_SIZE,
    GC_BATCH_SIZE,
  ]);
});

it("executes one pass for competing alarms and drains it before removing the vault", async () => {
  const { engine, clock, upload, blobStorage, sqlite, holdNextDeletion } = await createGcFixture();
  await upload(testId("stale"), 9);
  clock.advanceTo(30_100);
  const deletion = holdNextDeletion();
  const first = engine.maintenance.run();
  await deletion.started;
  const second = engine.maintenance.run();
  const purge = engine.vault.purge(author.vaultId);
  expect(sqlite.blobStore.readBlob(testId("stale"))?.state).toBe("deleting");
  deletion.release();
  await Promise.all([first, second, purge]);
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
  expect(sqlite.handle.exec("SELECT * FROM maintenance_jobs").toArray()).toEqual([]);
});

it("keeps a GC deadline added while the alarm is finishing its previous batch", async () => {
  const { clock, engine, objects, upload, alarm, scheduler, sqlite } = await createGcFixture();
  await upload(testId("first"), 7);
  const due = alarm.getAlarm();
  if (due === null) throw new Error("expected a GC alarm");
  clock.advanceTo(due + 1);

  // Model an upload arriving during the asynchronous health alarm update.
  const defer = scheduler.defer.bind(scheduler);
  vi.spyOn(scheduler, "defer").mockImplementationOnce(async (key, at, now) => {
    expect(key).toBe("health_summary_flush");
    await defer(key, at, now);
    await upload(testId("second"), 9);
  });
  await engine.maintenance.run();
  expect([...objects]).toEqual([testBlobKey("second")]);
  const next = sqlite.handle
    .exec<{ due_at: number }>("SELECT due_at FROM maintenance_jobs WHERE key = 'blob_gc'")
    .one().due_at;
  expect(next).toBeGreaterThan(clock.now());
  expect(alarm.getAlarm()).toBeLessThanOrEqual(next);
  clock.advanceTo(next);
  await engine.maintenance.run();
  expect(objects.size).toBe(0);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("publishes health in the same alarm even when storage I/O advances the clock", async () => {
  const { clock, engine, upload, alarm, statusWriter, holdNextDeletion } = await createGcFixture();
  await upload(testId("expired"), 8);
  clock.advanceTo(alarm.getAlarm()!);
  const held = holdNextDeletion();
  const drain = engine.maintenance.run();
  await held.started;
  clock.advanceTo(clock.now() + 125);
  held.release();
  await drain;
  expect(statusWriter.upsert).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ storageUsedBytes: 0 }),
    clock.now(),
  );
  expect(alarm.getAlarm()).toBeNull();
});

it("rechecks disabled cleanup after an hour and clears the job when finished", async () => {
  const canApplyPolicy = vi.fn(async () => true).mockResolvedValueOnce(false);
  const { clock, engine, upload, usage, sqlite } = await createGcFixture({ canApplyPolicy });
  const jobs = () =>
    sqlite.handle.exec("SELECT due_at FROM maintenance_jobs WHERE key = 'blob_gc'").toArray();
  await upload(testId("old"), 1);
  clock.advanceTo(30_100);
  await engine.maintenance.run();
  expect(usage()).toBe(1);
  expect(jobs()).toEqual([{ due_at: 3_630_100 }]);
  clock.advanceTo(3_630_100);
  await engine.maintenance.run();
  expect(usage()).toBe(0);
  expect(jobs()).toEqual([]);
});
