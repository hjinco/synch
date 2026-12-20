import { drizzle as drizzleDurable } from "drizzle-orm/durable-sqlite";
import type {
  CoordinatorDb,
  CoordinatorSqlCursor,
  CoordinatorSqlValue,
  CoordinatorStorageHandle,
} from "../../../server/engine";
import * as doSchema from "../../../server/db/do";

export class DurableObjectCoordinatorStorageHandle implements CoordinatorStorageHandle {
  readonly db: CoordinatorDb;

  constructor(private readonly storage: DurableObjectStorage) {
    this.db = drizzleDurable(storage, { schema: doSchema });
  }

  databaseBytes(): number {
    return this.storage.sql.databaseSize;
  }

  exec<T extends Record<string, CoordinatorSqlValue> = Record<string, CoordinatorSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): CoordinatorSqlCursor<T> {
    return this.storage.sql.exec<T>(query, ...bindings);
  }
}
