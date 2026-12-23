import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";
import type { RefreshTask } from "./contracts";

export const REFRESH_BATCH_SIZE = 100;

export function createRefreshStore(db: AppDb) {
  return {
    async refreshes(organizationId?: string) {
      if (organizationId === undefined) {
        return db
          .select()
          .from(s.sharingRefresh)
          .orderBy(asc(s.sharingRefresh.createdAt), asc(s.sharingRefresh.vaultId))
          .limit(REFRESH_BATCH_SIZE);
      }
      return db
        .select({
          vaultId: s.sharingRefresh.vaultId,
          revision: s.sharingRefresh.revision,
          createdAt: s.sharingRefresh.createdAt,
        })
        .from(s.sharingRefresh)
        .innerJoin(s.vault, eq(s.vault.id, s.sharingRefresh.vaultId))
        .where(eq(s.vault.organizationId, organizationId))
        .orderBy(asc(s.sharingRefresh.createdAt), asc(s.sharingRefresh.vaultId))
        .limit(REFRESH_BATCH_SIZE);
    },
    async deferRefreshes(tasks: RefreshTask[]) {
      if (tasks.length < REFRESH_BATCH_SIZE) return;
      // A full batch of unavailable vaults must not starve later revocations.
      // Successful deliveries are gone. Never move a newer revision.
      const revisions = Object.fromEntries(tasks.map((task) => [task.vaultId, task.revision]));
      await db
        .update(s.sharingRefresh)
        .set({ createdAt: sql`(select max(created_at) + 1 from sharing_refresh)` })
        .where(
          sql`(vault_id, revision) in (select key, value from json_each(${JSON.stringify(revisions)}))`,
        );
    },
    async finishRefresh(vaultId: string, revision: string) {
      await db
        .delete(s.sharingRefresh)
        .where(and(eq(s.sharingRefresh.vaultId, vaultId), eq(s.sharingRefresh.revision, revision)));
    },
    async finishRefreshes(tasks: RefreshTask[]) {
      if (tasks.length === 0) return;
      const revisions = Object.fromEntries(tasks.map((task) => [task.vaultId, task.revision]));
      await db
        .delete(s.sharingRefresh)
        .where(
          sql`(vault_id, revision) in (select key, value from json_each(${JSON.stringify(revisions)}))`,
        );
    },
  };
}
