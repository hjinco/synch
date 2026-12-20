import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import * as schema from "../../../server/db/d1";
import type { AppDb } from "../../../server/db/client";

export function createDb(database: D1Database): AppDb {
  return drizzleD1(database, {
    schema,
  });
}
