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
  const { engine, upload, objects } = await createTestEngine();
  await upload(testId("blob"), 42);
  await engine.entries.commit(author, {
    mutations: [
      {
        entryId: testId("entry"),
        mutationId: testId("m1"),
        op: "upsert",
        blobId: testId("blob"),
        baseRevision: 0,
        encryptedMetadata: "encrypted",
      },
    ],
  });
  await engine.blobs.delete("token", author.vaultId, testId("blob"));
  expect([...objects]).toEqual([testBlobKey("blob")]);
  expect(engine.vault.storageStatus().storageUsedBytes).toBe(42);
});
