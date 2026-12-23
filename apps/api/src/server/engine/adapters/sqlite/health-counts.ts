import { sql } from "drizzle-orm";
import type { CoordinatorDb, CoordinatorStorageHandle } from "./storage-handle";

// The predicates match the original snapshot aggregates, including legacy
// blob states. Keep all trigger inputs local to the schema.
const counters = [
  { table: "entries", counter: "entry_count", column: "deleted", value: "0" },
  { table: "blobs", counter: "live_blob_count", column: "state", value: "'live'" },
] as const;

// A fresh import needs no per-row counter writes before the first summary.
// Install the triggers and seed their counts in one synchronous transaction.
// A restart observes either two valid counts or the original NULLs.
export function initializeHealthCounts(handle: CoordinatorStorageHandle) {
  return handle.db.transaction(() => {
    for (const { table, counter, column, value } of counters) {
      const isCounted = `NEW.${column} = ${value}`;
      const wasCounted = `OLD.${column} = ${value}`;
      handle.exec(`CREATE TRIGGER IF NOT EXISTS ${counter}_insert
				AFTER INSERT ON ${table} WHEN ${isCounted}
				BEGIN UPDATE coordinator_state SET ${counter} = ${counter} + 1 WHERE id = 1; END`);
      handle.exec(`CREATE TRIGGER IF NOT EXISTS ${counter}_delete
				AFTER DELETE ON ${table} WHEN ${wasCounted}
				BEGIN UPDATE coordinator_state SET ${counter} = ${counter} - 1 WHERE id = 1; END`);
      handle.exec(`CREATE TRIGGER IF NOT EXISTS ${counter}_update
				AFTER UPDATE OF ${column} ON ${table} WHEN (${isCounted}) <> (${wasCounted})
				BEGIN UPDATE coordinator_state SET ${counter} = ${counter} + (${isCounted}) - (${wasCounted}) WHERE id = 1; END`);
    }
    return handle
      .exec<{ entryCount: number; liveBlobCount: number }>(`
			UPDATE coordinator_state
			SET entry_count = (SELECT count(*) FROM entries WHERE deleted = 0),
			    live_blob_count = (SELECT count(*) FROM blobs WHERE state = 'live')
			WHERE id = 1
			RETURNING entry_count AS entryCount, live_blob_count AS liveBlobCount
		`)
      .one();
  });
}

// Bulk purge also removes the state row. Drop the triggers in that same
// transaction so SQLite need not maintain counts for every removed object.
export function dropHealthCountTriggers(db: CoordinatorDb) {
  for (const { counter } of counters) {
    for (const event of ["insert", "delete", "update"]) {
      db.run(sql.raw(`DROP TRIGGER IF EXISTS ${counter}_${event}`));
    }
  }
}
