import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import {
  confirmUpload,
  objectRequest,
  restoredSessions,
  uploadPlan,
} from "../../../../../test/helpers/upload-sessions";
import { testId } from "../../../../../test/helpers/uuid";
import { block } from "../../../../../test/helpers/v3-objects";
import {
  author,
  createGcFixture,
  createTestEngine,
} from "../../../../../test/helpers/vault-engine";
import {
  openExclusiveSqliteConnection,
  SqliteCoordinatorStorageHandle,
} from "../../../../deploy/runtimes/bun/storage-handle";
import { V3_UPLOAD_IDLE_MS } from "../../domain/blobs/v3-objects";

afterEach(closeAllTestSqliteCoordinators);

it.each(["begin", "cancel"] as const)("drains the %s alarm before shutdown", async (operation) => {
  const { engine, scheduler } = await createGcFixture();
  const plan = uploadPlan("shutdown");
  if (operation === "cancel") await engine.uploads.begin(author, plan);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const arm = scheduler.ensureArmed.bind(scheduler);
  vi.spyOn(scheduler, "ensureArmed").mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    await arm();
  });
  const pending =
    operation === "begin"
      ? engine.uploads.begin(author, plan)
      : engine.uploads.cancel(author, plan.transferId);
  await started.promise;
  let stopped = false;
  const shutdown = engine.stopMaintenance().then(() => {
    stopped = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
  } finally {
    release.resolve();
    await Promise.all([pending, shutdown]);
  }
});

it("re-arms lost GC on begin replay without extending or recharging the upload", async () => {
  const { engine, alarm, clock, usage } = await createGcFixture();
  const plan = uploadPlan("lost-alarm");
  const expiresAt = clock.now() + V3_UPLOAD_IDLE_MS;
  alarm.setAlarm.mockImplementation(() => {
    throw new Error("alarm unavailable");
  });
  const original = await engine.uploads.begin(author, plan);
  expect(alarm.getAlarm()).toBeNull();
  alarm.setAlarm.mockReset();
  clock.advanceTo(200);
  expect(await engine.uploads.begin(author, plan)).toEqual(original);
  expect(usage()).toBe(plan.root.sizeBytes);
  expect(alarm.getAlarm()).toBe(expiresAt);
  clock.advanceTo(expiresAt);
  await engine.maintenance.run();
  expect(usage()).toBe(0);
});

it("reopens the file after losing a declaration response and resumes only missing members", async () => {
  const { sqlite, engine, clock } = await createGcFixture();
  const plan = uploadPlan("resume", "block", 2);
  const { transferId } = plan;
  const [a, b] = [testId("first"), testId("second")].sort();
  const batch = {
    transferId,
    parentId: plan.root.blobId,
    batch: 0,
    children: [block(a), block(b)],
  };
  await engine.uploads.begin(author, plan);
  await engine.uploads.declare(author, batch);
  await confirmUpload(engine.uploads, author, plan, block(a));
  const observed = sqlite.unitOfWork.stores.objects.read(b);
  await engine.stopMaintenance();
  const file = sqlite.sqlite.filename;
  sqlite.sqlite.close(true);
  const db = openExclusiveSqliteConnection(file);
  try {
    clock.advanceTo(400);
    const { uploads, stores } = restoredSessions(new SqliteCoordinatorStorageHandle(db), clock.now);
    const status = await uploads.begin(author, plan);
    expect(status).toMatchObject({
      phase: "open",
      missingCount: 2,
      expiresAt: 100 + V3_UPLOAD_IDLE_MS,
    });
    expect(await uploads.declare(author, batch)).toEqual({
      replay: true,
      nextBatch: 1,
      missingIds: [b],
    });
    expect(stores.objects.read(b)).toEqual(observed);
    await confirmUpload(uploads, author, plan, block(b));
    await confirmUpload(uploads, author, plan);
    await uploads.seal(author, transferId);
    expect(await uploads.begin(author, plan)).toMatchObject({ phase: "sealed", missingCount: 0 });
    expect(stores.state.readStorageUsedBytes()).toBe(192);
    expect(stores.state.currentCursor()).toBe(0);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close(true);
  }
});

it("rechecks revoked access after a quota wait and does not charge the queued session", async () => {
  const runtime = createTestRuntime();
  const { engine, sqlite, holdNextDeletion } = await createTestEngine({
    runtime,
    readAccess: async () => ({
      suspended: false,
      grants: [{ userId: author.userId, accessVersion: 2 }],
    }),
  });
  await engine.vault.applyPolicy(author.vaultId, {
    storageLimitBytes: 64,
    versionHistoryRetentionDays: 1,
  });
  const old = uploadPlan("old");
  await engine.uploads.begin(author, old);
  await engine.uploads.cancel(author, old.transferId);
  const hold = holdNextDeletion();
  const fresh = uploadPlan("queued");
  const queued = engine.uploads.begin(author, fresh);
  await hold.started;
  try {
    await engine.access.refreshSharing(author.vaultId);
  } finally {
    hold.release();
  }
  await expect(queued).rejects.toMatchObject({ code: "vault_access_denied" });
  expect(sqlite.unitOfWork.stores.uploads.read(fresh.transferId)).toBeNull();
  expect(sqlite.cursorStore.readStorageUsedBytes()).toBe(0);
});

it("rejects an old confirmation after cancellation, GC and reuse of both client IDs", async () => {
  const { engine, usage, sqlite } = await createGcFixture();
  const { uploads } = engine;
  const plan = uploadPlan("original");
  await uploads.begin(author, plan);
  const request = objectRequest(plan);
  const generation = () => sqlite.unitOfWork.stores.objects.read(request.blobId)!.storageGeneration;
  const old = generation();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stale = uploads.put(
    author,
    request,
    new ReadableStream({
      start(c) {
        controller = c;
      },
    }),
  );
  await uploads.cancel(author, plan.transferId);
  await engine.blobs.runGc();
  expect(usage()).toBe(0);
  await uploads.begin(author, plan);
  expect(generation()).not.toBe(old);
  controller.enqueue(new Uint8Array(64));
  controller.close();
  await expect(stale).rejects.toThrow("invalid_object");
  expect(await uploads.status(author, { transferId: plan.transferId })).toMatchObject({
    phase: "open",
    missingCount: 1,
  });
  expect(await confirmUpload(uploads, author, plan)).toMatchObject({ phase: "sealed" });
  expect(usage()).toBe(64);
});

it("lets existing writes finish and leases renew or close during a quota pause", async () => {
  const { engine, usage, limit, holdNextDeletion, clock, blobStorage } = await createGcFixture();
  const { uploads } = engine;
  await limit(128);
  const old = uploadPlan("old");
  const pending = uploadPlan("pending");
  await uploads.begin(author, old);
  await uploads.begin(author, pending);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<"stored">();
  blobStorage.putCiphertext.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const writing = confirmUpload(uploads, author, pending);
  await started.promise;
  await uploads.cancel(author, old.transferId);
  const hold = holdNextDeletion();
  const waiting = uploads.begin(author, uploadPlan("waiting"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock.advanceTo(200);
  finish.resolve("stored");
  expect(await writing).toMatchObject({ phase: "sealed" });
  await hold.started;
  try {
    clock.advanceTo(300);
    expect(await uploads.renew(author, pending.transferId)).toMatchObject({
      expiresAt: 300 + V3_UPLOAD_IDLE_MS,
    });
    expect(await uploads.cancel(author, pending.transferId)).toBe(true);
    expect(usage()).toBe(128);
  } finally {
    hold.release();
  }
  expect(await waiting).toMatchObject({ phase: "open" });
  expect(usage()).toBe(128);
  await engine.stopMaintenance();
  await expect(confirmUpload(uploads, author, pending)).rejects.toThrow("not_found");
  await expect(uploads.cancel(author, pending.transferId)).rejects.toThrow("not_found");
});
