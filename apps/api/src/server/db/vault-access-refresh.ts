import { and, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "./client";
import * as s from "./d1";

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
