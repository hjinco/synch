import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type * as doSchema from "../../../db/do";

export type CoordinatorDb = BaseSQLiteDatabase<"sync", unknown, typeof doSchema>;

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
