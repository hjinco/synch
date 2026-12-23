import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";

afterEach(() => {
  vi.restoreAllMocks();
  closeAllTestSqliteCoordinators();
});

it("rejects explicit deletion when sync is paused", async () => {
  const { engine, upload, objects } = await createTestEngine();
  await upload(testId("blob"), 42);
  engine.vault.setSyncPause(author.vaultId, "maintenance");
  await expect(engine.blobs.delete("token", author.vaultId, testId("blob"))).rejects.toMatchObject({
    code: "sync_paused",
  });
  expect([...objects]).toEqual([testBlobKey("blob")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(42);
});

it("keeps a referenced blob on explicit deletion", async () => {
  const { engine, sqlite, upload, objects } = await createTestEngine();
  await upload(testId("blob"), 42);
  sqlite.unitOfWork.run(({ blobs, entries, state }) => {
    blobs.updateState(testId("blob"), "live", null);
    entries.upsertEntry({
      entryId: testId("entry"),
      revision: 1,
      blobId: testId("blob"),
      encryptedMetadata: "encrypted",
      deleted: false,
      updatedSeq: 1,
      updatedAt: Date.now(),
      updatedByUserId: author.userId,
      updatedByLocalVaultId: author.localVaultId,
      lastMutationId: testId("m1"),
    });
    state.saveCommit(1, Date.now());
  });
  await engine.blobs.delete("token", author.vaultId, testId("blob"));
  expect([...objects]).toEqual([testBlobKey("blob")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(42);
});
