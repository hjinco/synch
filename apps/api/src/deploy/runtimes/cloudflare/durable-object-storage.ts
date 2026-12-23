import { drizzle } from "drizzle-orm/durable-sqlite";

import * as doSchema from "../../../server/db/do";
import doMigrations from "../../../../drizzle-do/migrations";
import { purgeCoordinatorState, type CoordinatorStorageLifecycle } from "../../../server/engine";
import { formatLogError } from "../../../server/platform/logging";

const migrationSql: Record<string, string> = doMigrations.migrations;

export class DurableCoordinatorStorage implements CoordinatorStorageLifecycle {
  constructor(private readonly ctx: DurableObjectState) {}

  async migrate(): Promise<void> {
    const { storage, id } = this.ctx;
    const { sql } = storage;
    let migration: string | undefined;
    let statementNumber: number | undefined;
    try {
      // Drizzle's DO migrator replaces SQLite errors with "Rollback". Keep its
      // journal format and let transactionSync roll back on the original error.
      storage.transactionSync(() => {
        sql.exec(`CREATE TABLE IF NOT EXISTS __drizzle_migrations (
					id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric
				)`);
        const { latest } = sql
          .exec<{ latest: number | null }>(
            "SELECT max(created_at) AS latest FROM __drizzle_migrations",
          )
          .one();

        for (const entry of doMigrations.journal.entries) {
          if (latest !== null && entry.when <= latest) continue;
          migration = entry.tag;
          const script = migrationSql[`m${String(entry.idx).padStart(4, "0")}`];
          if (!script) throw new Error(`Missing migration: ${migration}`);
          for (const [index, statement] of script.split("--> statement-breakpoint").entries()) {
            statementNumber = index + 1;
            sql.exec(statement);
          }
          statementNumber = undefined;
          sql.exec(
            "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('', ?)",
            entry.when,
          );
        }
      });
    } catch (error) {
      console.error("[sync-coordinator] migration failed", {
        objectId: id.toString(),
        vaultId: id.name,
        migration,
        statementNumber,
        error: formatLogError(error),
      });
      throw error;
    }
  }

  async purgeVaultState(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    purgeCoordinatorState(drizzle(this.ctx.storage, { schema: doSchema }));
  }
}
