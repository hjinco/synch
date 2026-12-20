import { testId } from "../../../../../test/helpers/uuid";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalDiskBlobObjectStorage } from "../../../../deploy/runtimes/bun/local-disk-object-storage";
import { BlobTransferService } from "./service";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { VaultActivity } from "../../../engine/application/vault/activity";
import { BlobOperationLocks } from "../../../engine/application/blobs/operation-locks";
import { createBlobOperations } from "../../../engine/application/blobs/uploads";
import { createBlobDeletion } from "../../../engine/application/blobs/deletion";
import { createBlobGc } from "../../../engine/application/blobs/gc";
import {
  createSqliteCoordinator,
  closeAllTestSqliteCoordinators,
} from "../../../../../test/helpers/sqlite-coordinator";

let directory: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  closeAllTestSqliteCoordinators();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

it("retains a completed object after a failed retry until GC removes its object and accounting together", async () => {
  const runtime = createTestRuntime(1_000);
  const { unitOfWork, blobStore, healthStore } = await createSqliteCoordinator();
  directory = mkdtempSync(path.join(tmpdir(), "synch-upload-cleanup-"));
  const storage = new LocalDiskBlobObjectStorage(directory);
  const keys = {
    blobObjectKey: (vaultId: string, blobId: string) => `${vaultId}/${blobId}`,
    blobObjectKeyPrefix: (vaultId: string) => `${vaultId}/`,
  };
  const health = {
    scheduleSummaryFlush: vi.fn(async () => {}),
    notifyStorageStatusChanged: vi.fn(),
  };
  const scheduler = { ensureArmed: vi.fn(async () => {}), defer: vi.fn(async () => {}) };
  const blobLocks = new BlobOperationLocks();
  const activity = new VaultActivity(runtime.now);
  const gc = createBlobGc({
    runtime,
    stores: unitOfWork.stores,
    activity,
    deletion: createBlobDeletion({
      blobLocks,
      unitOfWork,
      blobStorage: storage,
      objectKeyBuilder: keys,
    }),
    maintenanceScheduler: scheduler,
    healthService: health,
    mayCollect: async () => true,
  });
  const verifier = {
    verifySyncToken: vi.fn(async () => ({
      sid: "sid-1",
      socketExp: 10_000,
      sub: "user",
      displayName: "User",
      vaultId: testId("vault-1"),
      localVaultId: testId("device"),
      scope: "vault:sync" as const,
      iat: 0,
      exp: 10_000,
    })),
  };
  const blobs = createBlobOperations({
    activity,
    blobLocks,
    now: runtime.now,
    syncTokenService: verifier,
    unitOfWork,
    gc,
    socketService: { closeAllSockets: vi.fn() },
    blobGracePeriodMs: 100,
    healthService: health,
  });
  const transfer = new BlobTransferService(
    verifier,
    {
      stageBlob: (input) => blobs.stage(input.token, input.vaultId, input.blobId, input.sizeBytes),
      abortStagedBlob: (input) => blobs.abort(input.vaultId, input.blobId),
      canReadBlob: ({ vaultId, blobId, token }) => blobs.canRead(vaultId, blobId, token),
    },
    storage,
    keys,
  );
  const upload = (text: string) =>
    transfer.uploadBlob({
      vaultId: testId("vault-1"),
      blobId: testId("blob"),
      token: "token",
      declaredSizeBytes: 4,
      body: new Response(text).body!,
    });

  await upload("good");
  runtime.advanceTo(1_010);
  await expect(upload("bad")).rejects.toMatchObject({ code: "size_mismatch" });
  expect(
    await new Response(await storage.download(`${testId("vault-1")}/${testId("blob")}`)).text(),
  ).toBe("good");
  expect(blobStore.readBlob(testId("blob"))).toMatchObject({ state: "staged", deleteAfter: 1_110 });
  expect(healthStore.readStorageStatus().storageUsedBytes).toBe(4);
  expect(scheduler.ensureArmed).toHaveBeenCalled();

  runtime.advanceTo(1_109);
  await gc.runGc(testId("vault-1"));
  expect(await storage.exists(`${testId("vault-1")}/${testId("blob")}`)).toBe(true);
  runtime.advanceTo(1_110);
  await gc.runGc(testId("vault-1"));
  expect(await storage.exists(`${testId("vault-1")}/${testId("blob")}`)).toBe(false);
  expect(blobStore.readBlob(testId("blob"))).toBeNull();
  expect(healthStore.readStorageStatus().storageUsedBytes).toBe(0);
});
