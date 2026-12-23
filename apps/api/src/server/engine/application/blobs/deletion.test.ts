import { afterEach, expect, it, vi } from "vitest";
import { stageBlobForTest } from "../../../../../test/helpers/coordinator";
import {
  createSqliteCoordinator,
  closeAllTestSqliteCoordinators,
} from "../../../../../test/helpers/sqlite-coordinator";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";
import { createBlobDeletion } from "./deletion";
import { BlobOperationLocks } from "./operation-locks";

afterEach(closeAllTestSqliteCoordinators);

it.each(["gc", "repair"] as const)(
  "commits the %s claim and retry before issuing storage I/O",
  async (mode) => {
    const { unitOfWork, sqlite, handle, vaultId } = await createSqliteCoordinator();
    const { blobs, state } = unitOfWork.stores;
    const id = testId("old");
    const now = 100 + STAGED_BLOB_STALE_MS;
    const retryAt = now + maintenanceRetryDelayMs(1);
    stageBlobForTest(unitOfWork, id, 7, 100, 200);

    const storageRequest = vi.fn((keys: readonly string[]) => {
      expect(sqlite.inTransaction).toBe(false);
      expect(keys).toEqual([testBlobKey("old")]);
      expect(blobs.readBlob(id)).toMatchObject({ state: "deleting", deleteAfter: retryAt });
      expect(
        handle.exec("SELECT due_at FROM maintenance_jobs WHERE key = 'blob_gc'").one(),
      ).toEqual({ due_at: retryAt });
      expect(state.readStorageUsedBytes()).toBe(7);
    });
    const deletion = createBlobDeletion({
      unitOfWork,
      blobLocks: new BlobOperationLocks(),
      objectKeyBuilder: {
        blobObjectKey(vault, blob) {
          expect(sqlite.inTransaction).toBe(true);
          return `${vault}/${blob}`;
        },
      },
      blobStorage: {
        delete: async (key) => storageRequest([key]),
        deleteMany: async (keys) => {
          storageRequest(keys);
          return { failedKeys: [] };
        },
      },
    });
    if (mode === "gc") {
      expect(await deletion.collectBatch(vaultId, now, now)).toEqual({
        deleted: 1,
        failedKeys: [],
      });
    } else {
      expect(await deletion.deleteStaleStage(vaultId, id, now)).toEqual({ kind: "deleted" });
    }
    expect(storageRequest).toHaveBeenCalledTimes(1);
    expect(blobs.readBlob(id)).toBeNull();
    expect(state.readStorageUsedBytes()).toBe(0);
  },
);

it("skips an in-flight repair even when its retry becomes due during a GC batch", async () => {
  const { unitOfWork, vaultId } = await createSqliteCoordinator();
  const id = testId("repair");
  const now = 100 + STAGED_BLOB_STALE_MS;
  const retryAt = now + maintenanceRetryDelayMs(1);
  stageBlobForTest(unitOfWork, id, 7, 100, 200);
  stageBlobForTest(unitOfWork, testId("other"), 3, 100, 200);
  const deleteMany = vi.fn(async (_keys: readonly string[]) => ({ failedKeys: [] }));
  const deletion = createBlobDeletion({
    unitOfWork,
    blobLocks: new BlobOperationLocks(),
    objectKeyBuilder: { blobObjectKey: (vault, blob) => `${vault}/${blob}` },
    blobStorage: {
      deleteMany,
      async delete() {
        // The repair is still waiting for storage when scheduled GC runs.
        await deletion.collectBatch(vaultId, retryAt, retryAt);
        expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(7);
      },
    },
  });
  expect(await deletion.deleteStaleStage(vaultId, id, now)).toEqual({ kind: "deleted" });
  expect(deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("other")]);
  expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(0);
});
