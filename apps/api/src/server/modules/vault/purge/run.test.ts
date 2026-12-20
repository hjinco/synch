import { afterEach, expect, it, vi } from "vitest";
import { createTestAccountDb } from "../../../../../test/helpers/account-db";
import { organization, vault, vaultPurgeJob, vaultSyncStatus } from "../../../db/d1";
import { createLifecycleStore } from "../storage/lifecycle";
import { createPurgeJobStore } from "../storage/purge-jobs";
import { VaultPurgeService } from "./run";

const notice = { vaultName: "Notes", ownerEmail: "owner@example.com", lastCommitAt: null };

async function setup() {
  const db = await createTestAccountDb();
  await db
    .insert(organization)
    .values({ id: "org", name: "Org", slug: "org", createdAt: new Date() });
  await db
    .insert(vault)
    .values({ id: "v", name: "Notes", organizationId: "org", activeKeyVersion: 1 });
  const lifecycle = createLifecycleStore(db);
  const jobs = createPurgeJobStore(db);
  return { db, lifecycle, jobs };
}

afterEach(() => vi.restoreAllMocks());

it.each(["sync", "share"])(
  "preserves a retention candidate after a concurrent %s",
  async (change) => {
    const { db, lifecycle } = await setup();
    const now = Date.now();
    if (change === "sync") {
      await db.insert(vaultSyncStatus).values({
        vaultId: "v",
        lastCommitAt: now,
        lastFlushedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await db.update(vault).set({ sharedAt: new Date(now) });
    }
    expect((await lifecycle.beginVaultDeletion("v", notice)).job).toBeUndefined();
    expect((await db.select().from(vault))[0].deletedAt).toBeNull();
    expect(await db.select().from(vaultPurgeJob)).toHaveLength(0);
  },
);

it("recovers an expired lease and fences out the previous worker", async () => {
  const { db, jobs, lifecycle } = await setup();
  const { job: first } = await lifecycle.beginVaultDeletion("v", notice);
  if (!first) throw new Error("expected the first attempt to be reserved");
  expect((await lifecycle.beginVaultDeletion("v")).job).toBeUndefined();
  const now = first.availableAt;
  expect(first.notice).toEqual(notice);
  expect(await jobs.claim(now - 1, now + 100)).toBeUndefined();
  const next = await jobs.claim(now, now + 100);
  expect(next.attempt).toBe(2);
  expect(await jobs.finishPurge(first, now + 10)).toBe(false);
  await jobs.retry(first, now, "stale");
  await jobs.complete(first);
  expect(await db.select().from(vault)).toHaveLength(1);
  expect(await db.select().from(vaultPurgeJob)).toEqual([next]);
});

it("retries failed purges and resumes notification delivery after the vault row is gone", async () => {
  const { db, jobs, lifecycle } = await setup();
  const { job } = await lifecycle.beginVaultDeletion("v", notice);
  if (!job) throw new Error("expected reserved job");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const purgeVault = vi.fn(async () => {}).mockRejectedValueOnce(new Error("storage offline"));
  const enqueueDeletionNotice = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("mail offline"));
  const worker = new VaultPurgeService(jobs, { purgeVault }, { enqueueDeletionNotice });

  expect(await worker.attempt(job)).toBe("failed");
  const [failed] = await db.select().from(vaultPurgeJob);
  expect(failed).toMatchObject({ status: "failed", lastError: "storage offline", purgedAt: null });
  expect((await db.select().from(vault))[0].deletedAt).toBeTruthy();
  await worker.run();
  expect(purgeVault).toHaveBeenCalledTimes(1);

  clock.mockReturnValue(failed.availableAt);
  await worker.run();
  expect(await db.select().from(vault)).toEqual([]);
  const [pendingNotice] = await db.select().from(vaultPurgeJob);
  expect(pendingNotice).toMatchObject({ purgedAt: failed.availableAt, lastError: "mail offline" });
  clock.mockReturnValue(pendingNotice.availableAt);
  await worker.run();
  expect(purgeVault).toHaveBeenCalledTimes(2);
  expect(enqueueDeletionNotice).toHaveBeenCalledTimes(2);
  expect(await db.select().from(vaultPurgeJob)).toEqual([]);
});
