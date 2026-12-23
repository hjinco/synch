import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { uploadPlan } from "../../../../../test/helpers/upload-sessions";
import { sealUpload } from "../../../../../test/helpers/v3-commit";
import { testId } from "../../../../../test/helpers/uuid";
import { transfers } from "../../../db/do";
import { blobObjectKey } from "../../../platform/blob/object-key";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";
import { READ_LEASE_MS, type ObjectQuery } from "../../domain/transfers/download";

afterEach(closeAllTestSqliteCoordinators);
const day = 86_400_000;

async function directFixture(kind: "whole" | "block", size = 64) {
  const canApplyPolicy = vi.fn(async () => true);
  const f = await createGcFixture({ canApplyPolicy });
  const { entries, uploads, downloads } = f.engine;
  const plan = uploadPlan("direct");
  const {
    entryId,
    mutationId,
    root: { blobId: rootId },
  } = plan;
  if (kind === "whole") {
    await f.engine.vault.applyPolicy(author.vaultId, {
      storageLimitBytes: 0,
      versionHistoryRetentionDays: 1,
    });
    await f.upload(rootId, size);
    f.sqlite.unitOfWork.run(({ blobs, entries: entryStore, state }) => {
      blobs.updateState(rootId, "live", null);
      entryStore.upsertEntry({
        entryId,
        revision: 1,
        blobId: rootId,
        encryptedMetadata: "old",
        deleted: false,
        updatedSeq: 1,
        updatedAt: f.clock.now(),
        updatedByUserId: author.userId,
        updatedByLocalVaultId: author.localVaultId,
        lastMutationId: mutationId,
      });
      state.saveCommit(1, f.clock.now());
    });
  } else {
    await entries.commitV3(author, { mutations: [await sealUpload(uploads, author, plan)] });
  }
  const ref = { rootId, entryId, revision: 1 };
  const query = { ...ref, objectId: rootId };
  const get = (actor = author, signal?: AbortSignal) => downloads.get(actor, query, signal);
  const pinRows = () =>
    f.sqlite.handle.db
      .select()
      .from(transfers)
      .all()
      .filter((t) => t.direction === "read" && t.phase === "open");
  const row = () => f.sqlite.unitOfWork.stores.blobs.readBlob(rootId);
  const remove = () =>
    entries.commitV3(author, {
      mutations: [
        {
          mutationId: testId("delete"),
          entryId,
          baseRevision: 1,
          op: "delete",
          contentRef: null,
          encryptedMetadata: envelope("removed"),
        },
      ],
    });
  f.blobStorage.download.mockImplementation(async () => new Response(new Uint8Array(size)).body);
  return { ...f, downloads, get, pinRows, row, remove, ref, query, canApplyPolicy };
}

it("reuses the crash-recovery alarm across completed downloads and skips empty cleanup", async () => {
  const f = await directFixture("block");
  f.clock.advanceTo(60_000);
  await f.engine.maintenance.run();
  const receiptAlarm = f.alarm.getAlarm();
  f.canApplyPolicy.mockClear();
  f.statusWriter.upsert.mockClear();
  const leaseAlarm = f.clock.now() + READ_LEASE_MS;
  for (let i = 0; i < 10; i++) {
    const { body } = await f.get();
    expect((await new Response(body).arrayBuffer()).byteLength).toBe(64);
    expect(f.pinRows()).toEqual([]);
    expect(f.alarm.getAlarm()).toBe(leaseAlarm);
    f.clock.advanceTo(f.clock.now() + 60_000);
  }
  f.clock.advanceTo(leaseAlarm);
  await f.engine.maintenance.run();
  expect(f.canApplyPolicy).not.toHaveBeenCalled();
  expect(f.statusWriter.upsert).not.toHaveBeenCalled();
  expect(f.alarm.getAlarm()).toBe(receiptAlarm);
  expect(f.usage()).toBe(64);
});

it("schedules collection when the last reader releases a parked legacy deletion", async () => {
  const f = await directFixture("whole");
  await f.remove();
  f.clock.advanceTo(day);
  const { body } = await f.get();
  f.clock.advanceTo(day + 60_000);
  await f.engine.maintenance.run();
  expect(f.row()).toMatchObject({ state: "pending_delete", deleteAfter: null });
  expect(f.alarm.getAlarm()).toBe(day + READ_LEASE_MS);
  await body.cancel();
  const due = f.alarm.getAlarm()!;
  expect(due).toBeLessThan(day + READ_LEASE_MS);
  f.clock.advanceTo(due);
  await f.engine.maintenance.run();
  expect(f.usage()).toBe(0);
});

it.each(["whole", "block"] as const)(
  "streams one %s from its original key and keeps its lease through EOF",
  async (kind) => {
    const f = await directFixture(kind);
    const { rootId } = f.ref;
    const generation = f.row()!.storageGeneration;
    const key = blobObjectKey(
      author.vaultId,
      rootId,
      generation ? { kind: "block", generation } : undefined,
    );
    const exists = vi.spyOn(f.blobStorage, "exists");
    const result = await f.get();
    expect(f.blobStorage.download).toHaveBeenCalledExactlyOnceWith(key, expect.any(AbortSignal));
    expect(exists).not.toHaveBeenCalled();
    expect(Object.keys(result).sort()).toEqual(["body", "sizeBytes"]);
    expect(result.sizeBytes).toBe(64);
    expect(f.pinRows()).toMatchObject([
      { rootId, baseRevision: 1, expiresAt: 100 + READ_LEASE_MS },
    ]);
    const reader = result.body.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array(64));
    expect(f.pinRows()).toHaveLength(1);
    expect((await reader.read()).done).toBe(true);
    expect(f.pinRows()).toEqual([]);
    await reader.cancel();
    await f.engine.blobs.runGc();
    expect(f.usage()).toBe(64);
  },
);

it.each(["whole", "block"] as const)(
  "denies client leases and mismatched paths for a %s before storage",
  async (kind) => {
    const f = await directFixture(kind);
    const { downloads, ref, query } = f;
    const other = testId("other");
    for (const invalid of [
      { ...query, objectId: other },
      { ...query, pageId: other },
      { ...query, revision: 2 },
      { ...query, revision: 0 },
      { ...query, entryId: other },
      { ...query, readId: other },
      { rootId: query.rootId, objectId: query.objectId, readId: other },
    ])
      await expect(downloads.get(author, invalid as ObjectQuery)).rejects.toThrow();
    const input = { ...ref, readId: other };
    await expect(downloads.acquire(author, input)).rejects.toThrow("invalid_root_kind");
    await expect(downloads.release(author, input)).rejects.toThrow("invalid_root_kind");
    await expect(f.get({ ...author, authExpiresAt: 100 })).rejects.toThrow("invalid_token");
    await expect(f.get({ ...author, vaultId: other })).rejects.toThrow("vault_mismatch");
    expect(f.blobStorage.download).not.toHaveBeenCalled();
    expect(f.pinRows()).toEqual([]);
  },
);

it.each(["whole", "block"] as const)(
  "protects simultaneous %s streams independently after the last history expires",
  async (kind) => {
    const f = await directFixture(kind);
    await f.remove();
    f.clock.advanceTo(day);
    const actor = { ...author, authExpiresAt: day + 10 };
    const a = await f.get(actor);
    const b = await f.get(actor);
    const [first, second] = f.pinRows();
    expect(first.transferId).not.toBe(second.transferId);
    expect(f.row()?.state).toBe(kind === "whole" ? "pending_delete" : "live");
    await a.body.cancel();
    await a.body.cancel();
    expect(f.pinRows()).toHaveLength(1);
    await f.limit(64);
    f.clock.advanceTo(day + 100);
    await f.engine.blobs.runGc();
    await expect(f.get()).rejects.toThrow("invalid_reference");
    // No consumer reads for longer than both the initial lease and GC grace.
    f.clock.advanceTo(day + 3 * READ_LEASE_MS + 123);
    const pressure = { ...uploadPlan("pressure"), entryId: testId("other") };
    await expect(f.engine.uploads.begin(author, pressure)).rejects.toThrow("quota_exceeded");
    await f.engine.blobs.runGc();
    expect(f.usage()).toBe(64);
    expect(f.row()).not.toBeNull();
    expect(f.pinRows()[0].expiresAt).toBeGreaterThan(f.clock.now());
    expect(new Uint8Array(await new Response(b.body).arrayBuffer())).toEqual(new Uint8Array(64));
    expect(f.pinRows()).toEqual([]);
    f.clock.advanceTo(f.clock.now() + V3_DELETE_GRACE_MS);
    await f.engine.blobs.runGc();
    expect(f.row()).toBeNull();
    expect(f.usage()).toBe(0);
  },
);

it("never authorizes a missing revision via an identical current or historical block", async () => {
  const f = await directFixture("block");
  const { rootId, entryId } = f.ref;
  const mutations = [1, 2, 3].map((baseRevision) => ({
    mutationId: testId("rename-" + baseRevision),
    entryId,
    baseRevision,
    op: "upsert" as const,
    contentRef: { rootKind: "block" as const, rootId },
    encryptedMetadata: envelope("renamed"),
  }));
  await f.engine.entries.commitV3(author, { mutations });
  // Only revision 2 was auto-captured in this time bucket.
  for (const revision of [1, 3]) {
    await expect(f.downloads.get(author, { ...f.query, revision })).rejects.toThrow(
      "invalid_reference",
    );
  }
  for (const revision of [2, 4]) {
    const res = await f.downloads.get(author, { ...f.query, revision });
    await res.body.cancel();
  }
  expect(f.blobStorage.download).toHaveBeenCalledTimes(2);
});

it("streams a large whole with backpressure while keeping only the requested chunk in flight", async () => {
  const chunk = new Uint8Array(64 * 1024);
  const f = await directFixture("whole", 1440 * chunk.byteLength);
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) =>
    controller.enqueue(chunk),
  );
  const cancel = vi.fn();
  f.blobStorage.download.mockResolvedValue(
    new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
  );
  const { body } = await f.get();
  expect(pull).not.toHaveBeenCalled();
  const reader = body.getReader();
  expect((await reader.read()).value).toBe(chunk);
  expect(pull).toHaveBeenCalledTimes(1);
  await reader.cancel();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(f.pinRows()).toEqual([]);
});

it.each(["staged", "deleting"] as const)(
  "rejects a %s legacy key even with retained history",
  async (state) => {
    const f = await directFixture("whole");
    await f.remove();
    f.sqlite.blobStore.updateState(f.ref.rootId, state, f.clock.now());
    await expect(f.get()).rejects.toThrow("invalid_reference");
    expect(f.pinRows()).toEqual([]);
  },
);

it.each(["whole", "block"] as const)("enforces the recorded %s size through EOF", async (kind) => {
  const f = await directFixture(kind);
  for (const actual of [63, 65]) {
    f.blobStorage.download.mockResolvedValueOnce(new Response(new Uint8Array(actual)).body);
    const { body, sizeBytes } = await f.get();
    expect(sizeBytes).toBe(64);
    await expect(new Response(body).arrayBuffer()).rejects.toThrow("size_mismatch");
    expect(f.pinRows()).toEqual([]);
    expect(f.usage()).toBe(64);
  }
});

it.each(["open", "absent", "body"] as const)(
  "releases after a storage failure at %s",
  async (failure) => {
    const f = await directFixture("block");
    const get = f.blobStorage.download;
    if (failure === "open") get.mockRejectedValueOnce(new Error("backend offline"));
    if (failure === "absent") get.mockResolvedValueOnce(null);
    if (failure === "body")
      get.mockResolvedValueOnce(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("read failed"));
          },
        }),
      );
    await expect(f.get().then(({ body }) => new Response(body).arrayBuffer())).rejects.toThrow();
    expect(f.pinRows()).toEqual([]);
    expect(f.usage()).toBe(64);
  },
);

it.each(["pause", "renewal", "abort", "shutdown"] as const)(
  "cancels a stalled storage body on %s",
  async (event) => {
    const f = await directFixture("whole");
    const cancel = vi.fn();
    f.blobStorage.download.mockResolvedValueOnce(new ReadableStream({ cancel }));
    const controller = new AbortController();
    const { body } = await f.get(author, controller.signal);
    const pending = body.getReader().read();
    const rejected = pending.catch((error) => error);
    if (event === "pause") f.engine.vault.setSyncPause(author.vaultId, "repair");
    if (event === "renewal")
      f.sqlite.handle.exec(`CREATE TRIGGER ignore_renew BEFORE UPDATE OF expires_at ON transfers
		WHEN NEW.phase = 'open' BEGIN SELECT RAISE(IGNORE); END`);
    if (event === "abort") controller.abort();
    if (event === "shutdown") await f.engine.stopMaintenance();
    if (event !== "shutdown") f.clock.advanceTo(100 + READ_LEASE_MS / 2);
    expect(await rejected).toBeInstanceOf(Error);
    expect(cancel).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.pinRows()).toEqual([]));
  },
);

it("keeps a pending whole pinned and shutdown waiting until asynchronous storage cancellation settles", async () => {
  const f = await directFixture("whole");
  await f.remove();
  f.clock.advanceTo(day);
  const stopped = Promise.withResolvers<void>();
  const cancel = vi.fn(() => stopped.promise);
  f.blobStorage.download.mockResolvedValueOnce(new ReadableStream({ cancel }));
  const { body } = await f.get();
  const cancellation = body.cancel();
  f.clock.advanceTo(day + READ_LEASE_MS * 2);
  await f.engine.blobs.runGc();
  expect(f.usage()).toBe(64);
  expect(f.pinRows()).toHaveLength(1);
  expect(f.pinRows()[0].expiresAt).toBeGreaterThan(f.clock.now());
  let shutdownComplete = false;
  const shutdown = f.engine.stopMaintenance().then(() => {
    shutdownComplete = true;
  });
  await Promise.resolve();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(shutdownComplete).toBe(false);
  stopped.resolve();
  await Promise.all([cancellation, shutdown]);
  expect(f.pinRows()).toEqual([]);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each(["timeout", "abort", "shutdown"] as const)(
  "cancels a late storage response after %s during open",
  async (event) => {
    const f = await directFixture("whole");
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<ReadableStream<Uint8Array>>();
    const cancel = vi.fn();
    f.blobStorage.download.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    });
    const signal = new AbortController();
    const rejected = f.get(author, signal.signal).catch((error) => error);
    await started.promise;
    if (event === "timeout") f.clock.advanceTo(10_100);
    if (event === "abort") signal.abort();
    const shutdown = event === "shutdown" ? f.engine.stopMaintenance() : undefined;
    expect(await rejected).toBeInstanceOf(Error);
    f.clock.advanceTo(100 + 2 * READ_LEASE_MS);
    expect(f.pinRows()).toHaveLength(1);
    expect(f.pinRows()[0].expiresAt).toBeGreaterThan(f.clock.now());
    late.resolve(new ReadableStream({ cancel }));
    await (shutdown ?? f.engine.stopMaintenance());
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(f.pinRows()).toEqual([]);
  },
);

it("falls back to durable expiry if closing a legacy lease fails", async () => {
  const f = await directFixture("whole");
  await f.remove();
  f.clock.advanceTo(day);
  const stream = await f.get();
  f.sqlite.handle.exec(`CREATE TRIGGER fail_release BEFORE DELETE ON transfers
		WHEN OLD.direction = 'read' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  await stream.body.cancel();
  f.sqlite.handle.exec("DROP TRIGGER fail_release");
  expect(f.pinRows()).toHaveLength(1);
  f.clock.advanceTo(day + READ_LEASE_MS - 1);
  await f.engine.blobs.runGc();
  expect(f.usage()).toBe(64);
  f.clock.advanceTo(day + READ_LEASE_MS);
  await f.engine.blobs.runGc();
  expect(f.pinRows()).toEqual([]);
  expect(f.usage()).toBe(0);
});
