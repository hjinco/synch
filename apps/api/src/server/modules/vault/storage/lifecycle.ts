import { and, asc, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { VaultInactivityNotice, InactiveVaultCandidate } from "../retention/types";

import { queueVaultRefreshes } from "../../../db/vault-access-refresh";
import type { AppDb } from "../../../db/client";
import * as schema from "../../../db/d1";

import { PURGE_LEASE_MS } from "./purge-jobs";

export function createLifecycleStore(db: AppDb) {
  return {
    async beginVaultDeletion(vaultId: string, notice?: VaultInactivityNotice) {
      const { vault, vaultPurgeJob, vaultSyncStatus } = schema;
      // A candidate can sync again or become shared while earlier purges run.
      const retentionGuard =
        notice &&
        and(
          isNull(vault.sharedAt),
          sql`(SELECT ${vaultSyncStatus.lastCommitAt} FROM ${vaultSyncStatus}
					WHERE ${vaultSyncStatus.vaultId} = ${vault.id}) IS ${notice.lastCommitAt}`,
        );
      const deletingVault = and(eq(vault.id, vaultId), isNotNull(vault.deletedAt))!;
      const now = Date.now();
      const [claimed, , , [job]] = await db.batch([
        db
          .update(vault)
          .set({ deletedAt: new Date(now) })
          .where(and(eq(vault.id, vaultId), isNull(vault.deletedAt), retentionGuard))
          .returning({ id: vault.id }),
        db
          .insert(vaultPurgeJob)
          .select(
            db
              .select({
                vaultId: vault.id,
                status: sql`'running'`.as("status"),
                availableAt: sql`${now + PURGE_LEASE_MS}`.as("available_at"),
                attempt: sql`1`.as("attempt"),
                lastError: sql`NULL`.as("last_error"),
                purgedAt: sql`NULL`.as("purged_at"),
                notice: sql`${notice ? JSON.stringify(notice) : null}`.as("notice"),
              })
              .from(vault)
              .where(deletingVault),
          )
          .onConflictDoNothing(),
        queueVaultRefreshes(db, deletingVault),
        db.select().from(vaultPurgeJob).where(eq(vaultPurgeJob.vaultId, vaultId)),
      ]);
      return { job: claimed.length ? job : undefined, status: job?.status ?? null };
    },

    /**
     * Owner-held vaults whose newest content commit (or creation, when nothing
     * was ever committed) is at or before `inactiveSince`.
     */
    async listInactiveVaultCandidates(
      inactiveSince: number,
      afterVaultId: string | null,
      limit: number,
    ): Promise<InactiveVaultCandidate[]> {
      const rows = await db
        .select({
          vaultId: schema.vault.id,
          organizationId: schema.vault.organizationId,
          vaultName: schema.vault.name,
          ownerEmail: schema.user.email,
          lastCommitAt: schema.vaultSyncStatus.lastCommitAt,
        })
        .from(schema.vault)
        .innerJoin(schema.member, eq(schema.member.organizationId, schema.vault.organizationId))
        .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
        .leftJoin(schema.vaultSyncStatus, eq(schema.vaultSyncStatus.vaultId, schema.vault.id))
        .where(
          and(
            isNull(schema.vault.deletedAt),
            isNull(schema.vault.sharedAt),
            eq(schema.member.role, "owner"),
            lte(
              sql`coalesce(${schema.vaultSyncStatus.lastCommitAt}, ${schema.vault.createdAt})`,
              inactiveSince,
            ),
            afterVaultId ? gt(schema.vault.id, afterVaultId) : undefined,
          ),
        )
        .orderBy(asc(schema.vault.id))
        .limit(limit);

      return rows;
    },
  };
}
