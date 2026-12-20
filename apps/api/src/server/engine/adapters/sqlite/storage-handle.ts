import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as doSchema from "../../../db/do";

// Drizzle's raw get() returns positional rows on Bun and named rows on Durable
// SQLite. Use all() for raw SQL or a typed select().get() on both runtimes.
export type CoordinatorDb = Omit<BaseSQLiteDatabase<"sync", unknown, typeof doSchema>, "get">;

export interface CoordinatorSqlCursor<T> {
  toArray(): T[];
  one(): T;
}

export type CoordinatorSqlValue = ArrayBuffer | string | number | null;

export interface CoordinatorStorageHandle {
  readonly db: CoordinatorDb;
  /** Use raw SQL when a query must execute as a single statement on both runtimes. */
  exec<T extends Record<string, CoordinatorSqlValue> = Record<string, CoordinatorSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): CoordinatorSqlCursor<T>;
}

/** Count direct changes without materializing RETURNING rows on Durable SQLite.
 * Both calls must run synchronously on the same connection. */
export function runChanges(
  handle: CoordinatorStorageHandle,
  statement: { run(): unknown },
): number {
  const result = statement.run();
  // bun:sqlite already returns the count. Drizzle's Durable driver returns void.
  if (
    result &&
    typeof result === "object" &&
    "changes" in result &&
    typeof result.changes === "number"
  ) {
    return result.changes;
  }
  return handle.exec<{ n: number }>("SELECT changes() AS n").one().n;
}
