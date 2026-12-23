import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { VaultActivity } from "../vault/activity";
import { createQuotaReclaimer } from "./pressure";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";

afterEach(() => {
  vi.restoreAllMocks();
  closeAllTestSqliteCoordinators();
});

const listPage = { sinceCursor: 0, targetCursor: null, after: null, limit: 10 };
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

it("retries a reservation once after reclaiming only overdue, unprotected bytes", async () => {
  const { sqlite, clock, limit, usage, upload, reserveV3, objects } = await createGcFixture();
  await limit(100);
  await upload(testId("old"), 60);
  await upload(testId("pinned"), 20);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("pinned"), "live", null);
    entries.upsertEntry({
      entryId: testId("note"),
      revision: 1,
      blobId: testId("pinned"),
      encryptedMetadata: "abc",
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("m"),
    });
    state.saveCommit(1, clock.now());
  });
  clock.advanceTo(111);
  await upload(testId("recent"), 20);
  const created = await reserveV3(testId("new"), 60);
  expect([...objects].sort()).toEqual(
    [
      `${author.vaultId}/v3/blocks/${testId("new")}/${created.rootGeneration}`,
      testBlobKey("pinned"),
      testBlobKey("recent"),
    ].sort(),
  );
  expect(usage()).toBe(100);
  await expect(reserveV3(testId("overspend"), 32)).rejects.toMatchObject({
    code: "quota_exceeded",
  });
});

it("rechecks quota pressure when a scheduled pass yields to the arriving upload", async () => {
  const policy = Promise.withResolvers<boolean>();
  const checking = Promise.withResolvers<void>();
  const { engine, clock, limit, upload, reserveV3, objects } = await createGcFixture({
    canApplyPolicy: async () => {
      checking.resolve();
      return policy.promise;
    },
  });
  await limit(32);
  await upload(testId("old"), 32);
  clock.advanceTo(30_100);
  const maintenance = engine.maintenance.run();
  await checking.promise;
  const replacement = reserveV3(testId("new"), 32);
  // Allow the reservation to join the running pass while its policy check is pending.
  await turn();
  policy.resolve(true);
  const [, created] = await Promise.all([maintenance, replacement]);
  expect([...objects]).toEqual([
    `${author.vaultId}/v3/blocks/${testId("new")}/${created.rootGeneration}`,
  ]);
});

it("can reclaim more than one page for a reservation", async () => {
  const { clock, limit, upload, reserveV3, usage, blobStorage } = await createGcFixture();
  await limit(GC_BATCH_SIZE + 1);
  for (let i = 0; i <= GC_BATCH_SIZE; i++) await upload(testId("old-" + i), 1);
  clock.advanceTo(111);
  await reserveV3(testId("large"), GC_BATCH_SIZE + 1);
  expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([
    GC_BATCH_SIZE,
    1,
  ]);
  expect(usage()).toBe(GC_BATCH_SIZE + 1);
});

it("stops after eight pressure passes and leaves the last page for idle cleanup", async () => {
  const { clock, limit, reserveV3, engine, sqlite, blobStorage, usage } = await createGcFixture();
  const total = 8 * GC_BATCH_SIZE + 1;
  await limit(total);
  sqlite.unitOfWork.run((stores) => {
    for (let i = 0; i < total; i++) {
      stores.blobs.persistStage(testId("old-" + i), { now: 100, deleteAfter: 110, sizeBytes: 1 });
    }
    stores.state.adjustStorageUsedBytes(total);
    stores.maintenance.enqueueEarlier("blob_gc", 110, 100);
  });
  clock.advanceTo(110);
  await expect(reserveV3(testId("too-soon"), total)).rejects.toMatchObject({
    code: "quota_exceeded",
  });
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(8);
  expect(usage()).toBe(1);
  clock.advanceTo(30_110);
  await engine.maintenance.run();
  expect(usage()).toBe(0);
});

it("spends only confirmed bytes after partial deletion and respects backoff for the rest", async () => {
  const { clock, limit, upload, reserveV3, usage, objects, blobStorage } = await createGcFixture();
  await limit(100);
  await upload(testId("confirmed"), 40);
  await upload(testId("failed"), 60);
  clock.advanceTo(110);
  blobStorage.deleteMany.mockImplementationOnce(async () => {
    objects.delete(testBlobKey("confirmed"));
    return { failedKeys: [testBlobKey("failed")] };
  });
  const created = await reserveV3(testId("fits"), 40);
  expect(usage()).toBe(100);
  await expect(reserveV3(testId("excess"), 32)).rejects.toMatchObject({ code: "quota_exceeded" });
  expect([...objects].sort()).toEqual(
    [
      testBlobKey("failed"),
      `${author.vaultId}/v3/blocks/${testId("fits")}/${created.rootGeneration}`,
    ].sort(),
  );
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
});

it("admits only one of two competing reservations for the same reclaimed bytes", async () => {
  const { clock, limit, upload, reserveV3, usage, objects, blobStorage } = await createGcFixture();
  await limit(32);
  await upload(testId("expired"), 32);
  clock.advanceTo(110);
  const attempts = await Promise.allSettled([
    reserveV3(testId("one"), 32),
    reserveV3(testId("two"), 32),
  ]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find((a) => a.status === "rejected")).toMatchObject({
    reason: { code: "quota_exceeded" },
  });
  expect(usage()).toBe(32);
  expect(objects.size).toBe(1);
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
});

it("drains an admitted commit, then holds new sync work in only the pressured vault", async () => {
  const {
    engine,
    sqlite,
    clock,
    upload,
    reserveV3,
    limit,
    usage,
    blobStorage,
    holdNextDeletion,
    holdNextPreflight,
  } = await createGcFixture();
  const other = await createGcFixture();
  await limit(120);
  await upload(testId("expired"), 80);
  await upload(testId("committing"), 40);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("committing"), "live", null);
    entries.upsertEntry({
      entryId: testId("a"),
      revision: 1,
      blobId: testId("committing"),
      encryptedMetadata: "seed",
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("seed"),
    });
    state.saveCommit(1, clock.now());
  });
  clock.advanceTo(111);
  const preflight = holdNextPreflight();
  const mutation = {
    entryId: testId("a"),
    mutationId: testId("a"),
    op: "upsert" as const,
    baseRevision: 1,
    contentRef: { rootKind: "whole" as const, rootId: testId("committing") },
    encryptedMetadata: envelope("a"),
  };
  const commit = engine.entries.commitV3(author, { mutations: [mutation] });
  await preflight.started;
  const deletion = holdNextDeletion();
  const allocation = reserveV3(testId("new"), 48);
  await turn();
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();

  const finished = vi.fn();
  const pending = Promise.all([
    engine.entries.listStates(author, listPage).then(finished),
    engine.entries.listDeleted(author, { before: null, limit: 10 }).then(finished),
    engine.entries
      .listVersions(author, { entryId: testId("a"), before: null, limit: 10 })
      .then(finished),
    engine.entries
      .commitV3(author, {
        mutations: [
          {
            entryId: testId("b"),
            mutationId: testId("b"),
            op: "delete",
            baseRevision: 0,
            contentRef: null,
            encryptedMetadata: envelope("b"),
          },
        ],
      })
      .then(finished),
    engine.entries.purge(author, { entries: [] }).then(finished),
    reserveV3(testId("small"), 32).then(finished),
  ]);
  await other.reserveV3(testId("unrelated"), 32);
  await turn();
  expect(finished).not.toHaveBeenCalled();
  preflight.release();
  await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  await deletion.started;
  expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("expired")]);
  expect(finished).not.toHaveBeenCalled();
  deletion.release();
  await Promise.all([allocation, pending]);
  expect(finished).toHaveBeenCalledTimes(6);
  expect(usage()).toBe(120);
});

it("releases the gate at two seconds even when the previous commit has not drained", async () => {
  const { engine, sqlite, clock, limit, upload, reserveV3, blobStorage, holdNextPreflight } =
    await createGcFixture();
  await limit(64);
  await upload(testId("old"), 48);
  await upload(testId("live-entry"), 16);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("live-entry"), "live", null);
    entries.upsertEntry({
      entryId: testId("old"),
      revision: 1,
      blobId: testId("live-entry"),
      encryptedMetadata: envelope("seed"),
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("seed"),
    });
    state.saveCommit(1, clock.now());
  });
  clock.advanceTo(110);
  const preflight = holdNextPreflight();
  const commit = engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("old"),
        mutationId: testId("m"),
        op: "delete",
        baseRevision: 1,
        contentRef: null,
        encryptedMetadata: envelope("a"),
      },
    ],
  });
  await preflight.started;
  const attempt = reserveV3(testId("new"), 48);
  await turn();
  const finished = vi.fn();
  const page = engine.entries.listStates(author, listPage).then(finished);
  clock.advanceTo(2_109);
  await turn();
  expect(finished).not.toHaveBeenCalled();
  clock.advanceTo(2_110);
  await expect(attempt).rejects.toMatchObject({ code: "quota_exceeded" });
  await page;
  expect(finished).toHaveBeenCalledTimes(1);
  preflight.release();
  await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
});

it("shares two seconds between draining a commit and waiting for deletion", async () => {
  const {
    clock,
    engine,
    sqlite,
    limit,
    upload,
    reserveV3,
    usage,
    holdNextPreflight,
    holdNextDeletion,
  } = await createGcFixture();
  await limit(64);
  await upload(testId("expired"), 48);
  await upload(testId("current"), 16);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("current"), "live", null);
    entries.upsertEntry({
      entryId: testId("note"),
      revision: 1,
      blobId: testId("current"),
      encryptedMetadata: "seed",
      deleted: false,
      updatedSeq: 1,
      updatedAt: clock.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("seed"),
    });
    state.saveCommit(1, clock.now());
  });
  clock.advanceTo(110);
  const preflight = holdNextPreflight();
  const commit = engine.entries.commitV3(author, {
    mutations: [
      {
        entryId: testId("note"),
        mutationId: testId("m"),
        op: "upsert",
        baseRevision: 1,
        contentRef: { rootKind: "whole", rootId: testId("current") },
        encryptedMetadata: envelope("a"),
      },
    ],
  });
  await preflight.started;
  const deletion = holdNextDeletion();
  const allocation = reserveV3(testId("new"), 48);
  await turn();
  clock.advanceTo(1_610);
  preflight.release();
  await commit;
  await deletion.started;

  // The first 1,500 ms were spent draining, leaving 500 ms for the DELETE.
  const finished = vi.fn();
  const page = engine.entries.listStates(author, listPage).then(finished);
  clock.advanceTo(2_109);
  await turn();
  expect(finished).not.toHaveBeenCalled();
  clock.advanceTo(2_110);
  await expect(allocation).rejects.toMatchObject({ code: "quota_exceeded" });
  await page;
  expect(usage()).toBe(64);
  deletion.release();
  await engine.blobs.runGc();
  expect(usage()).toBe(16);
});

it("does not claim objects after the pressure budget expires during the policy check", async () => {
  const policy = Promise.withResolvers<boolean>();
  const checking = Promise.withResolvers<void>();
  const { engine, clock, limit, upload, reserveV3, blobStorage } = await createGcFixture({
    canApplyPolicy: () => {
      checking.resolve();
      return policy.promise;
    },
  });
  await limit(32);
  await upload(testId("old"), 32);
  clock.advanceTo(110);
  const pending = reserveV3(testId("new"), 32);
  await checking.promise;
  const page = engine.entries.listStates(author, listPage);
  clock.advanceTo(2_110);
  await expect(pending).rejects.toMatchObject({ code: "quota_exceeded" });
  await page;
  policy.resolve(true);
  await turn();
  expect(blobStorage.deleteMany).not.toHaveBeenCalled();
});

it("rechecks access before a held request can read or mutate a paused vault", async () => {
  const { engine, clock, limit, upload, reserveV3, holdNextDeletion } = await createGcFixture();
  await limit(32);
  await upload(testId("old"), 32);
  clock.advanceTo(110);
  const deletion = holdNextDeletion();
  const allocation = reserveV3(testId("new"), 32);
  await deletion.started;
  const held = [
    allocation,
    engine.entries.listStates(author, listPage),
    engine.entries.commitV3(author, {
      mutations: [
        {
          entryId: testId("entry"),
          mutationId: testId("mutation"),
          op: "delete",
          baseRevision: 1,
          contentRef: null,
          encryptedMetadata: envelope("deleted"),
        },
      ],
    }),
  ].map((request) => expect(request).rejects.toMatchObject({ code: "sync_paused" }));
  engine.vault.setSyncPause(author.vaultId, "maintenance");
  deletion.release();
  await Promise.all(held);
});

it("cancels queued requests on vault removal and waits for an in-flight delete", async () => {
  const { engine, clock, limit, upload, reserveV3, holdNextDeletion, objects } =
    await createGcFixture();
  await limit(32);
  await upload(testId("old"), 32);
  clock.advanceTo(110);
  const deletion = holdNextDeletion();
  const allocation = reserveV3(testId("new"), 32);
  await deletion.started;
  const requests = Promise.allSettled([
    allocation,
    engine.entries.listStates(author, listPage),
    reserveV3(testId("held"), 32),
  ]);
  const purge = engine.vault.purge(author.vaultId);
  for (const result of await requests) {
    expect(result).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
  }
  expect(objects.has(testBlobKey("old"))).toBe(true);
  deletion.release();
  await purge;
  expect(objects.size).toBe(0);
});

it("reopens admission after a failed pressure pass and keeps the failed object charged", async () => {
  const { engine, clock, upload, reserveV3, limit, usage, blobStorage } = await createGcFixture();
  await limit(32);
  await upload(testId("old"), 32);
  clock.advanceTo(111);
  const failed = Promise.withResolvers<{ failedKeys: string[] }>();
  blobStorage.deleteMany.mockImplementationOnce(() => failed.promise);
  const attempt = reserveV3(testId("new"), 32);
  await turn();
  const page = engine.entries.listStates(author, listPage);
  failed.reject(new Error("disk unavailable"));
  await expect(attempt).rejects.toMatchObject({ code: "quota_exceeded" });
  await expect(page).resolves.toMatchObject({ entries: [] });
  expect(usage()).toBe(32);
});

it("coalesces pressure requests, bounds their wait and never spends a pending deletion", async () => {
  const { engine, clock, limit, usage, upload, reserveV3, blobStorage, holdNextDeletion } =
    await createGcFixture();
  await limit(64);
  await upload(testId("old"), 64);
  clock.advanceTo(111);
  const deletion = holdNextDeletion();
  const attempts = Promise.allSettled([reserveV3(testId("one"), 64), reserveV3(testId("two"), 64)]);
  await deletion.started;
  expect(usage()).toBe(64);
  clock.advanceTo(2_110);
  const late = reserveV3(testId("late"), 32);
  clock.advanceTo(2_111);
  await expect(late).rejects.toMatchObject({ code: "quota_exceeded" });
  await expect(reserveV3(testId("during-slow-delete"), 32)).rejects.toMatchObject({
    code: "quota_exceeded",
  });
  expect(await attempts).toMatchObject([
    { status: "rejected", reason: { code: "quota_exceeded" } },
    { status: "rejected", reason: { code: "quota_exceeded" } },
  ]);
  expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
  deletion.release();
  await engine.blobs.runGc();
  expect(usage()).toBe(0);
});

it("does not let an impossible metadata request suppress a viable multi-pass payload reclamation", async () => {
  const runtime = createTestRuntime();
  const activity = new VaultActivity(runtime.now);
  let used = 1000;
  const collect = vi.fn(async () => {
    used -= 100;
    return "completed" as const;
  });
  const request = createQuotaReclaimer({
    activity,
    runtime,
    collect,
    hasWork: () => used > 0,
    state: {
      readStorageUsedBytes: () => used,
      readVaultLimits: () => ({ storageLimitBytes: 1000, versionHistoryRetentionDays: 1 }),
    },
  });
  const invalid = () => request(1001, { maximumUsedBytes: 900, usedBytes: () => used });
  expect(invalid()).toBeUndefined();
  const pending = request(250);
  expect(invalid()).toBeUndefined();
  await pending;
  expect(collect).toHaveBeenCalledTimes(3);
  expect(activity.isPaused).toBe(false);
});
