import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import type { Client } from "@libsql/client";
import * as schema from "../../../server/db/d1";
import type { AppDb } from "../../../server/db/client";

export function createLibsqlDb(client: Client): AppDb {
  return drizzleLibsql(client, {
    schema,
  });
}
