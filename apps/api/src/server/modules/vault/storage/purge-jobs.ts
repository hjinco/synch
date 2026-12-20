import { and, asc, eq, exists, isNotNull, lte, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import { vault, vaultPurgeJob as jobs } from "../../../db/d1";

export const PURGE_LEASE_MS = 15 * 60_000;

export type PurgeJob = typeof jobs.$inferSelect;

function owns(job: PurgeJob) {
  return and(
    eq(jobs.vaultId, job.vaultId),
    eq(jobs.attempt, job.attempt),
    eq(jobs.status, "running"),
  );
}

export function createPurgeJobStore(db: AppDb) {
  return {
    async claim(now: number, leaseUntil: number) {
      const next = db
        .select({ id: jobs.vaultId })
        .from(jobs)
        .where(lte(jobs.availableAt, now))
        .orderBy(asc(jobs.availableAt), asc(jobs.vaultId))
        .limit(1);
      const [claimed] = await db
        .update(jobs)
        .set({ attempt: sql`${jobs.attempt} + 1`, availableAt: leaseUntil, status: "running" })
        .where(eq(jobs.vaultId, next))
        .returning();
      return claimed;
    },

    async finishPurge(job: PurgeJob, now: number) {
      const owned = owns(job);
      const [, updated] = await db.batch([
        db
          .delete(vault)
          .where(
            and(
              eq(vault.id, job.vaultId),
              isNotNull(vault.deletedAt),
              exists(db.select({ id: jobs.vaultId }).from(jobs).where(owned)),
            ),
          ),
        db.update(jobs).set({ purgedAt: now }).where(owned).returning({ id: jobs.vaultId }),
      ]);
      return updated.length > 0;
    },

    async complete(job: PurgeJob) {
      await db.delete(jobs).where(owns(job));
    },

    async retry(job: PurgeJob, availableAt: number, lastError: string) {
      await db.update(jobs).set({ status: "failed", availableAt, lastError }).where(owns(job));
    },
  };
}
