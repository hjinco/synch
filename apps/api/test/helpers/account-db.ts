import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";

import { createLibsqlDb } from "../../src/deploy/runtimes/bun/app-db";

export const accountMigrations = fileURLToPath(new URL("../../drizzle", import.meta.url).href);

/** One migrated account database per test, closed even when setup fails. */
export async function createTestAccountDb() {
  const client = createClient({ url: ":memory:" });
  onTestFinished(() => client.close());
  await migrate(drizzle(client), { migrationsFolder: accountMigrations });
  return createLibsqlDb(client);
}
