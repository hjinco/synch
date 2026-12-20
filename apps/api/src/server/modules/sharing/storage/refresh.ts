import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDb } from "../../../db/client";
import * as s from "../../../db/d1";
import type { RefreshTask } from "./contracts";

const BATCH_SIZE = 100;

export function createRefreshStore(db: AppDb) {
  return {
    async refreshes() {
      return db
        .select()
        .from(s.sharingRefresh)
        .orderBy(asc(s.sharingRefresh.createdAt), asc(s.sharingRefresh.vaultId))
        .limit(BATCH_SIZE);
    },
    async deferRefreshes(tasks: RefreshTask[]) {
      if (tasks.length < BATCH_SIZE) return;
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
  };
}
