import { and, asc, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { InactiveVaultCandidate } from "../retention/types";

import type { AppDb } from "../../../db/client";
import * as schema from "../../../db/d1";

export function createLifecycleStore(db: AppDb) {
	return {
		/**
		 * Returns whether this call was the one that queued the deletion. The
		 * `deletedAt IS NULL` guard makes the transition a claim, so a scheduled
		 * purge cannot race a manual delete into queueing the same vault twice.
		 */
		async markVaultDeletionQueued(vaultId: string): Promise<boolean> {
			const claimed = await db
				.update(schema.vault)
				.set({
					deletedAt: new Date(),
					purgeStatus: "queued",
					purgeError: null,
				})
				.where(and(eq(schema.vault.id, vaultId), isNull(schema.vault.deletedAt)))
				.returning({ id: schema.vault.id });

			return claimed.length > 0;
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

		async markVaultPurgeRunning(vaultId: string): Promise<void> {
			await db
				.update(schema.vault)
				.set({
					purgeStatus: "running",
					purgeError: null,
				})
				.where(and(eq(schema.vault.id, vaultId), isNotNull(schema.vault.deletedAt)));
		},

		async markVaultPurgeFailed(vaultId: string, message: string): Promise<void> {
			await db
				.update(schema.vault)
				.set({
					purgeStatus: "failed",
					purgeError: message,
				})
				.where(and(eq(schema.vault.id, vaultId), isNotNull(schema.vault.deletedAt)));
		},

		async markVaultDeletionQueueFailed(vaultId: string, message: string): Promise<void> {
			await db
				.update(schema.vault)
				.set({
					deletedAt: null,
					purgeStatus: "failed",
					purgeError: message,
				})
				.where(eq(schema.vault.id, vaultId));
		},

		async hardDeleteVault(vaultId: string): Promise<void> {
			await db.delete(schema.vault).where(eq(schema.vault.id, vaultId));
		},
	};
}
