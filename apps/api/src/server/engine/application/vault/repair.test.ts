import { encodeId } from "../../../db/do/uuid";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { createBlobDeletion } from "../blobs/deletion";
import { BlobOperationLocks } from "../blobs/operation-locks";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { MAX_REPAIRABLE_STALE_STAGED_BLOBS } from "../../domain/vault-health/repair-policy";
import { afterEach, describe, expect, it, vi } from "vitest";

import { repairSyncState } from "./repair";
import { createPauseControls } from "./pause";
import { stageBlobForTest } from "../../../../../test/helpers/coordinator";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
  testSession,
} from "../../../../../test/helpers/sqlite-coordinator";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import type { BlobObjectRepository } from "../ports/blob-objects";

const repairTime = 5_000_000;
const objectKeyBuilder = {
  blobObjectKey: (vaultId: string, blobId: string) => `${vaultId}/${blobId}`,
  blobObjectKeyPrefix: (vaultId: string) => `${vaultId}/`,
};

afterEach(() => {
  closeAllTestSqliteCoordinators();
});

describe("vault sync repair", () => {
  it("joins overlapping repairs while storage still owns the first deletion", async () => {
    const runtime = createTestRuntime(repairTime);
    const { engine, blobStorage, sqlite } = await createTestEngine({ runtime });
    const { vaultId } = author;
    const blobId = testId("stale");
    stageBlobForTest(sqlite.unitOfWork, blobId, 12, 1, 2);
    sqlite.cursorStore.pauseSync(5, "staged blob stale remained staged for at least one hour");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const deletion = vi.spyOn(blobStorage, "delete").mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
    });
    const first = engine.vault.repair(vaultId);
    await started.promise;
    const second = engine.vault.repair(vaultId);
    await expect(engine.vault.repair(testId("other"))).rejects.toMatchObject({
      code: "vault_mismatch",
    });
    expect(sqlite.cursorStore.readSyncPause()?.pausedAt).toBe(5);
    expect(sqlite.blobStore.readBlob(blobId)?.state).toBe("deleting");
    finish.resolve();
    const results = await Promise.all([first, second]);
    expect(results[0]).toMatchObject({
      status: "repaired",
      deletedStagedBlobCount: 1,
      pause: null,
    });
    expect(results[1]).toEqual(results[0]);
    expect(deletion).toHaveBeenCalledTimes(1);
    expect(await engine.vault.repair(vaultId)).toMatchObject({ status: "not_paused" });
  });

  it.each([
    [2, "manual: incident: rollout"],
    [3, "staged blob stale remained staged for at least one hour"],
  ] as const)("preserves a pause replaced during recovery at %d", async (pausedAt, reason) => {
    const sqlite = await createSqliteCoordinator();
    const state = sqlite.cursorStore;
    state.pauseSync(2, "staged blob stale remained staged for at least one hour");
    const service = createRepairControls(sqlite, createBlobStorage(), {
      readNextGcAt: () => null,
      scheduleNow: async () => {
        state.clearSyncPause();
        state.pauseSync(pausedAt, reason);
      },
    });
    expect(await service.repairSyncState(author.vaultId)).toMatchObject({
      status: "manual_repair_required",
      issue: "pause_changed",
      pause: { pausedAt, reason },
    });
    expect(state.readSyncPause()).toEqual({ pausedAt, reason });
  });

  it("removes unreferenced stale staged blobs and clears the pause", async () => {
    const sqlite = await createSqliteCoordinator();
    const now = repairTime;
    stageBlobForTest(
      sqlite.unitOfWork,
      testId("blob-stale"),
      100,
      now - STAGED_BLOB_STALE_MS - 1,
      now - 1,
    );
    sqlite.handle.exec(
      "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
      now - 1,
      "staged blob blob-stale remained staged for at least one hour",
    );
    const blobStorage = createBlobStorage();
    const blobGcService = {
      scheduleNow: vi.fn(async () => {}),
      readNextGcAt: vi.fn(() => null),
    };
    const service = createRepairControls(sqlite, blobStorage, blobGcService);

    const result = await service.repairSyncState(testId("vault-1"));

    expect(result).toMatchObject({
      status: "repaired",
      deletedStagedBlobCount: 1,
      remainingStaleStagedBlobCount: 0,
      pause: null,
    });
    expect(blobStorage.delete).toHaveBeenCalledWith(testBlobKey("blob-stale"));
    expect(sqlite.blobStore.readBlob(testId("blob-stale"))).toBeNull();
    expect(sqlite.cursorStore.readSyncPause()).toBeNull();
    expect(blobGcService.scheduleNow).toHaveBeenCalledWith(expect.any(Number));
  });

  it("skips a stale staging row that a commit makes live while repair waits", async () => {
    const runtime = createTestRuntime();
    const { engine, upload, blobStorage, objects } = await createTestEngine({ runtime });
    await upload(testId("blob"), 7);
    runtime.advanceTo(runtime.now() + STAGED_BLOB_STALE_MS);

    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    vi.spyOn(blobStorage, "exists").mockImplementationOnce(async (key) => {
      started.resolve();
      await finish.promise;
      return objects.has(key);
    });
    const commit = engine.entries.commit(author, {
      mutations: [
        {
          entryId: testId("note"),
          op: "upsert",
          blobId: testId("blob"),
          mutationId: testId("add"),
          baseRevision: 0,
          encryptedMetadata: "note",
        },
      ],
    });
    await started.promise;
    const repair = engine.vault.repair(author.vaultId);
    finish.resolve();

    await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
    await expect(repair).resolves.toMatchObject({
      status: "not_paused",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 0,
    });
    expect(objects.has(testBlobKey("blob"))).toBe(true);
  });

  it("preserves a recently retried upload when its original stage is stale", async () => {
    const sqlite = await createSqliteCoordinator();
    const firstStage = repairTime - STAGED_BLOB_STALE_MS;
    stageBlobForTest(sqlite.unitOfWork, testId("retry"), 100, firstStage, firstStage + 10);
    stageBlobForTest(sqlite.unitOfWork, testId("retry"), 100, repairTime - 1, repairTime + 10);
    const storage = createBlobStorage();
    const result = await createRepairControls(sqlite, storage).repairSyncState(testId("vault-1"));

    expect(result).toMatchObject({ deletedStagedBlobCount: 0, remainingStaleStagedBlobCount: 0 });
    expect(storage.delete).not.toHaveBeenCalled();
    expect(sqlite.healthStore.readStorageStatus().storageUsedBytes).toBe(100);
    expect(sqlite.healthStore.readHealthSnapshot(repairTime, 1_000)?.oldestStagedBlobAgeMs).toBe(1);
  });

  it("keeps a paused vault when a stale blob is still referenced", async () => {
    const sqlite = await createSqliteCoordinator();
    const now = repairTime;
    stageBlobForTest(
      sqlite.unitOfWork,
      testId("blob-referenced"),
      100,
      now - STAGED_BLOB_STALE_MS - 1,
      now - 1,
    );
    sqlite.handle.exec(
      `
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
      encodeId(testId("entry-1")),
      1,
      encodeId(testId("blob-referenced")),
      "metadata",
      0,
      1,
      now,
      "user-1",
      encodeId(testId("local-1")),
      encodeId(testId("mutation-1")),
    );
    sqlite.handle.exec(
      "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
      now - 1,
      "staged blob blob-referenced remained staged for at least one hour",
    );
    const blobStorage = createBlobStorage();
    const service = createRepairControls(sqlite, blobStorage);

    const result = await service.repairSyncState(testId("vault-1"));

    expect(result).toMatchObject({
      status: "manual_repair_required",
      issue: "referenced_staged_blob",
      remainingStaleStagedBlobCount: 1,
    });
    expect(blobStorage.delete).not.toHaveBeenCalled();
    expect(sqlite.cursorStore.readSyncPause()).not.toBeNull();
  });

  it("clears a stale-blob pause when the staged row is already gone", async () => {
    const sqlite = await createSqliteCoordinator();
    const now = repairTime;
    sqlite.handle.exec(
      "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
      now - 1,
      "staged blob blob-gone remained staged for at least one hour",
    );
    const blobStorage = createBlobStorage();

    const result = await createRepairControls(sqlite, blobStorage).repairSyncState(
      testId("vault-1"),
    );

    expect(result).toMatchObject({
      status: "repaired",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 0,
      pause: null,
    });
    expect(blobStorage.delete).not.toHaveBeenCalled();
    expect(sqlite.cursorStore.readSyncPause()).toBeNull();
  });

  it("rolls back a failed key lookup and continues repairing other objects", async () => {
    const sqlite = await createSqliteCoordinator();
    const vaultId = testId("vault-1");
    const failed = testId("first");
    const stale = repairTime - STAGED_BLOB_STALE_MS;
    stageBlobForTest(sqlite.unitOfWork, failed, 10, stale - 2, repairTime - 1);
    stageBlobForTest(sqlite.unitOfWork, testId("second"), 20, stale - 1, repairTime - 1);
    sqlite.unitOfWork.stores.state.pauseSync(
      repairTime - 1,
      "staged blob first remained staged for at least one hour",
    );
    const reportError = vi.fn();
    const gc = { scheduleNow: vi.fn(async () => {}), readNextGcAt: () => null };
    const blobStorage = createBlobStorage();
    const result = await repairSyncState(
      {
        now: () => repairTime,
        reportError,
        stores: sqlite.unitOfWork.stores,
        deletion: createBlobDeletion({
          blobLocks: new BlobOperationLocks(),
          unitOfWork: sqlite.unitOfWork,
          blobStorage,
          objectKeyBuilder: {
            blobObjectKey(vault, id) {
              if (id === failed) throw new Error("invalid key");
              return objectKeyBuilder.blobObjectKey(vault, id);
            },
          },
        }),
        gc,
      },
      vaultId,
    );
    expect(result).toMatchObject({
      status: "manual_repair_required",
      issue: "blob_storage_delete_failed",
      deletedStagedBlobCount: 1,
      remainingStaleStagedBlobCount: 1,
    });
    expect(reportError).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      vaultId,
      blobId: failed,
      error: "invalid key",
    });
    expect(sqlite.blobStore.readBlob(failed)?.state).toBe("staged");
    expect(sqlite.cursorStore.readSyncPause()).not.toBeNull();
    expect(sqlite.unitOfWork.stores.state.readStorageUsedBytes()).toBe(10);
    expect(blobStorage.delete).toHaveBeenCalledExactlyOnceWith(testBlobKey("second"));
    expect(gc.scheduleNow).toHaveBeenCalledExactlyOnceWith(repairTime);
  });

  it("propagates a failed database claim during repair", async () => {
    const sqlite = await createSqliteCoordinator();
    stageBlobForTest(sqlite.unitOfWork, testId("blob"), 10, 1, 2);
    sqlite.handle.exec(`CREATE TRIGGER fail_claim BEFORE UPDATE OF state ON blobs
			BEGIN SELECT RAISE(ABORT, 'claim failed'); END`);
    const storage = createBlobStorage();
    await expect(
      createRepairControls(sqlite, storage).repairSyncState(testId("vault-1")),
    ).rejects.toThrow("claim failed");
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it("retains the charge and a durable claim on failed repair deletion", async () => {
    const sqlite = await createSqliteCoordinator();
    const now = repairTime;
    stageBlobForTest(
      sqlite.unitOfWork,
      testId("blob-stale"),
      100,
      now - STAGED_BLOB_STALE_MS - 1,
      now - 1,
    );
    sqlite.handle.exec(
      "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
      now - 1,
      "staged blob blob-stale remained staged for at least one hour",
    );
    const blobStorage = createBlobStorage({
      delete: vi.fn(async () => {
        throw new Error("object store unavailable");
      }),
    });

    const result = await createRepairControls(sqlite, blobStorage).repairSyncState(
      testId("vault-1"),
    );

    expect(result).toMatchObject({
      status: "manual_repair_required",
      issue: "blob_storage_delete_failed",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 0,
    });
    expect(sqlite.blobStore.readBlob(testId("blob-stale"))).toMatchObject({ state: "deleting" });
    expect(sqlite.healthStore.readStorageStatus().storageUsedBytes).toBe(100);
    expect(sqlite.cursorStore.readSyncPause()).not.toBeNull();
  });

  it("returns not_paused when vault state does not exist", async () => {
    const sqlite = await createSqliteCoordinator();
    vi.spyOn(sqlite.cursorStore, "vaultStateExistsFor").mockReturnValue(false);
    const blobStorage = createBlobStorage();

    const result = await createRepairControls(sqlite, blobStorage).repairSyncState(
      testId("vault-1"),
    );

    expect(result).toMatchObject({
      status: "not_paused",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 0,
      nextGcAt: null,
      pause: null,
    });
    expect(result.issue).toBeUndefined();
    expect(blobStorage.delete).not.toHaveBeenCalled();
  });

  it("keeps an unsupported pause reason without deleting staged blobs", async () => {
    const sqlite = await createSqliteCoordinator();
    const now = repairTime;
    stageBlobForTest(
      sqlite.unitOfWork,
      testId("blob-stale"),
      100,
      now - STAGED_BLOB_STALE_MS - 1,
      now - 1,
    );
    sqlite.handle.exec(
      "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
      now - 1,
      "manual operator hold",
    );
    const blobStorage = createBlobStorage();

    const result = await createRepairControls(sqlite, blobStorage).repairSyncState(
      testId("vault-1"),
    );

    expect(result).toMatchObject({
      status: "manual_repair_required",
      issue: "unsupported_pause_reason",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 1,
      nextGcAt: null,
      pause: {
        pausedAt: now - 1,
        reason: "manual operator hold",
      },
    });
    expect(blobStorage.delete).not.toHaveBeenCalled();
    expect(sqlite.blobStore.readBlob(testId("blob-stale"))).not.toBeNull();
    expect(sqlite.cursorStore.readSyncPause()).toMatchObject({
      reason: "manual operator hold",
    });
  });

  it("refuses repair when stale staged blobs exceed the repairable batch", async () => {
    const sqlite = await createSqliteCoordinator();
    const now = repairTime;
    const staleCount = MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1;
    for (let index = 0; index < staleCount; index += 1) {
      stageBlobForTest(
        sqlite.unitOfWork,
        testId(`blob-stale-${index}`),
        100,
        now - STAGED_BLOB_STALE_MS - 1,
        now - 1,
      );
    }
    sqlite.handle.exec(
      "UPDATE coordinator_state SET sync_paused_at = ?, sync_pause_reason = ? WHERE id = 1",
      now - 1,
      "staged blob blob-stale-0 remained staged for at least one hour",
    );
    const blobStorage = createBlobStorage();

    const result = await createRepairControls(sqlite, blobStorage).repairSyncState(
      testId("vault-1"),
    );

    expect(result).toMatchObject({
      status: "manual_repair_required",
      issue: "repair_limit_exceeded",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: staleCount,
      nextGcAt: null,
    });
    expect(blobStorage.delete).not.toHaveBeenCalled();
    expect(sqlite.cursorStore.readSyncPause()).not.toBeNull();
    expect(sqlite.blobStore.readBlob(testId("blob-stale-0"))).not.toBeNull();
  });
});

function createBlobStorage(overrides: Partial<BlobObjectRepository> = {}): BlobObjectRepository {
  return {
    putCiphertext: vi.fn(),
    download: vi.fn(),
    exists: vi.fn(async () => true),
    delete: vi.fn(async () => {}),
    deleteMany: vi.fn(async () => ({ failedKeys: [] })),
    deleteByPrefix: vi.fn(async () => {}),
    ...overrides,
  };
}

function createRepairControls(
  sqlite: Awaited<ReturnType<typeof createSqliteCoordinator>>,
  blobStorage: BlobObjectRepository,
  blobGcService: {
    scheduleNow: (now?: number) => Promise<void>;
    readNextGcAt: (now?: number) => number | null;
  } = {
    scheduleNow: vi.fn(async () => {}),
    readNextGcAt: vi.fn(() => null),
  },
) {
  const runtime = createTestRuntime(repairTime);
  const deletion = createBlobDeletion({
    blobLocks: new BlobOperationLocks(),
    unitOfWork: sqlite.unitOfWork,
    objectKeyBuilder,
    blobStorage,
  });
  return {
    ...createPauseControls(runtime, sqlite.cursorStore, { closeAllSockets: vi.fn() }),
    repairSyncState: (vaultId: string) =>
      repairSyncState(
        {
          now: runtime.now,
          reportError: runtime.reportError,
          stores: sqlite.unitOfWork.stores,
          deletion,
          gc: blobGcService,
        },
        vaultId,
      ),
  };
}

describe("manual sync pause", () => {
  it("persists a manual pause, preserves it across repair, and resumes idempotently", async () => {
    const sqlite = await createSqliteCoordinator();
    const service = createRepairControls(sqlite, createBlobStorage());
    const first = service.setSyncPause(testId("vault-1"), "excessive requests");
    expect(first.syncPause).toMatchObject({ reason: "manual: excessive requests" });
    expect(service.setSyncPause(testId("vault-1"), "another reason")).toEqual(first);
    const fresh = createRepairControls(sqlite, createBlobStorage());
    expect(fresh.readSyncPause(testId("vault-1"))).toEqual(first.syncPause);
    expect(await fresh.repairSyncState(testId("vault-1"))).toMatchObject({
      status: "manual_repair_required",
      issue: "unsupported_pause_reason",
    });
    expect(fresh.setSyncPause(testId("vault-1"), null)).toEqual({ syncPause: null });
    expect(fresh.setSyncPause(testId("vault-1"), null)).toEqual({ syncPause: null });
  });

  it("does not overwrite or clear an existing repair pause", async () => {
    const sqlite = await createSqliteCoordinator();
    sqlite.cursorStore.pauseSync(123, "repair required");
    const service = createRepairControls(sqlite, createBlobStorage());
    for (const reason of ["excessive requests", null]) {
      expect(() => service.setSyncPause(testId("vault-1"), reason)).toThrow("sync_repair_required");
    }
    expect(sqlite.cursorStore.readSyncPause()).toEqual({
      pausedAt: 123,
      reason: "repair required",
    });
    expect(() => service.setSyncPause("wrong-vault", null)).toThrow();
  });

  it("escalates an ordinary pause and keeps incident recovery under operator control", async () => {
    const sqlite = await createSqliteCoordinator();
    const service = createRepairControls(sqlite, createBlobStorage());
    const vaultId = testId("vault-1");
    sqlite.cursorStore.pauseSync(123, "manual: wait");
    const incident = service.setSyncPause(vaultId, "Incident: restore checks");
    expect(incident.syncPause).toEqual({
      pausedAt: 123,
      reason: "manual: Incident: restore checks",
    });
    expect(() => service.setSyncPause(vaultId, null, "client")).toThrow("sync_paused");
    expect(service.setSyncPause(vaultId, "wait")).toEqual(incident);
    expect(service.setSyncPause(vaultId, null)).toEqual({ syncPause: null });
    service.setSyncPause(vaultId, "ordinary manual stop");
    expect(service.setSyncPause(vaultId, null, "client")).toEqual({ syncPause: null });
  });

  it("rejects a commit when paused while its asynchronous preflight is running", async () => {
    const sqlite = await createSqliteCoordinator();
    const committing = sqlite.commitEntries(testSession(), {
      mutations: [
        {
          mutationId: testId("delete-1"),
          entryId: testId("entry-1"),
          op: "delete",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "metadata",
        },
      ],
    });
    sqlite.cursorStore.pauseSync(repairTime, "manual: stop");
    await expect(committing).rejects.toMatchObject({ code: "sync_paused" });
    expect(sqlite.cursorStore.currentCursor()).toBe(0);
    expect(sqlite.entryStore.readEntry(testId("entry-1"))).toBeNull();
  });
});
