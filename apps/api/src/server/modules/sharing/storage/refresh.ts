import { and, eq, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";

export function createRefreshStore(db: AppDb) {
	return {
		async refreshes() {
			return db.select().from(s.sharingRefresh).limit(100);
		},
		async finishRefresh(vaultId: string, revision: string) {
			await db
				.delete(s.sharingRefresh)
				.where(and(eq(s.sharingRefresh.vaultId, vaultId), eq(s.sharingRefresh.revision, revision)));
		},
	};
}

export function queueVaultRefreshes(db: AppDb, vaultFilter: SQL, ...conditions: SQL[]) {
	const revision = crypto.randomUUID();
	const createdAt = Date.now();
	return db
		.insert(s.sharingRefresh)
		.select(
			db
				.select({
					vaultId: s.vault.id,
					revision: sql<string>`${revision}`.as("revision"),
					createdAt: sql<number>`${createdAt}`.as("createdAt"),
				})
				.from(s.vault)
				.where(and(vaultFilter, ...conditions)),
		)
		.onConflictDoUpdate({ target: s.sharingRefresh.vaultId, set: { revision, createdAt } });
}
