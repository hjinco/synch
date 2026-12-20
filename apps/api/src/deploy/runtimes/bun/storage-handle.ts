import { Database, type SQLQueryBindings } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type {
  CoordinatorDb,
  CoordinatorSqlCursor,
  CoordinatorSqlValue,
  CoordinatorStorageHandle,
} from "../../../server/engine";
import * as doSchema from "../../../server/db/do";

export class SqliteCoordinatorStorageHandle implements CoordinatorStorageHandle {
  readonly db: CoordinatorDb;

  constructor(private readonly sqlite: Database) {
    this.db = drizzle(sqlite, { schema: doSchema });
  }

  databaseBytes(): number {
    // Count pages in use, including index and WAL-backed changes. Free
    // pages can be reused without waiting for a VACUUM or checkpoint.
    const read = (name: string) => Number(this.sqlite.query(`PRAGMA ${name}`).values()[0][0]);
    return (read("page_count") - read("freelist_count")) * read("page_size");
  }

  /** Execute even when the caller ignores the cursor, just like Durable Object SQL. */
  exec<T extends Record<string, CoordinatorSqlValue> = Record<string, CoordinatorSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): CoordinatorSqlCursor<T> {
    using statement = this.sqlite.prepare<T, SQLQueryBindings[]>(query);
    const rows = statement.all(...(bindings as SQLQueryBindings[]));
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) {
          throw new Error(`expected exactly one row for query, got ${rows.length}: ${query}`);
        }
        return rows[0];
      },
    };
  }
}

/**
 * Opens the exclusive per-process SQLite lock: `locking_mode = EXCLUSIVE` plus an
 * immediate write forces SQLite to grab and hold the OS file lock right away
 * instead of lazily on first write. A second process opening the same file will
 * fail here with SQLITE_BUSY instead of silently racing the first. This is a
 * distinct safeguard from the per-vault in-process mutex (`VaultLockRegistry`):
 * it protects against a second *process* touching the file at all, not against
 * concurrent requests within one process.
 */
export function openExclusiveSqliteConnection(filePath: string): Database {
  const sqlite = new Database(filePath, { create: true, strict: true });
  try {
    // Match the existing vault connection policy, including fail-fast lock contention.
    sqlite.exec("PRAGMA busy_timeout = 200");
    sqlite.exec("PRAGMA foreign_keys = ON");
    sqlite.exec("PRAGMA journal_mode = WAL");
    sqlite.exec("PRAGMA locking_mode = EXCLUSIVE");
    sqlite.exec("BEGIN IMMEDIATE; COMMIT;");
  } catch (error) {
    sqlite.close(true);
    throw new Error(
      `failed to acquire exclusive lock on sqlite database at ${filePath}; is another synch process already running against this file?`,
      { cause: error },
    );
  }
  return sqlite;
}
