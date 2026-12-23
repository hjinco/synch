import { createClient } from "@libsql/client";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it, onTestFinished } from "vitest";

import { accountMigrations, createTestAccountDb } from "../../../../test/helpers/account-db";
import { createLibsqlDb } from "../../../deploy/runtimes/bun/app-db";
import { organization, polarSubscription } from "../../db/d1";
import { DrizzleBillingStore } from "../billing/storage/drizzle";
import { DrizzleSubscriptionExpiryStore } from "./storage";

it("excludes historical expirations while scheduling existing future periods", async () => {
  const client = createClient({ url: ":memory:" });
  onTestFinished(() => client.close());
  const migrations = readMigrationFiles({ migrationsFolder: accountMigrations });
  await client.migrate(migrations.slice(0, 13).flatMap((migration) => migration.sql));
  const future = Date.now() + 86_400_000;
  for (const [id, end] of [
    ["past", 1],
    ["future", future],
    ["open", null],
  ] as const) {
    await client.execute({
      sql: "INSERT INTO organization(id, name, slug, created_at) VALUES (?, ?, ?, 1)",
      args: [id, id, id],
    });
    await client.execute({
      sql: `INSERT INTO polar_subscription
				(id, organization_id, product_id, polar_customer_id, polar_subscription_id, status, period_end)
				VALUES (?, ?, 'plus', ?, ?, 'active', ?)`,
      args: [id, id, id, id, end],
    });
  }
  await client.migrate(migrations[13]!.sql);
  const store = new DrizzleSubscriptionExpiryStore(createLibsqlDb(client));
  expect(await store.listDueOrganizations(new Date(future), undefined, 10)).toEqual(["future"]);
});

it("tracks each renewed period independently without changing billing timestamps", async () => {
  const db = await createTestAccountDb();
  const billing = new DrizzleBillingStore(db);
  const store = new DrizzleSubscriptionExpiryStore(db);
  const sub = {
    id: "sub",
    organizationId: "org",
    productId: "plus",
    polarCustomerId: "customer",
    polarSubscriptionId: "polar-sub",
    polarCheckoutId: null,
    status: "active",
    periodStart: null,
    periodEnd: new Date(1),
    cancelAtPeriodEnd: false,
  };
  await db
    .insert(organization)
    .values({ id: "org", name: "org", slug: "org", createdAt: new Date() });
  await billing.upsertPolarSubscription(sub);
  const [row] = await db.select().from(polarSubscription);
  const cutoff = new Date(Date.now() + 60_000);
  await store.markExpiriesRefreshed("org", new Date(row!.updatedAt.getTime() - 1));
  expect(await store.listDueOrganizations(cutoff, undefined, 10)).toEqual(["org"]);
  await store.markExpiriesRefreshed("org", cutoff);
  expect(await store.listDueOrganizations(cutoff, undefined, 10)).toEqual([]);
  expect(await db.select().from(polarSubscription)).toEqual([{ ...row, expiryRefreshed: true }]);

  const end = new Date(cutoff.getTime() + 1);
  await billing.upsertPolarSubscription({ ...sub, periodEnd: end });
  await store.markExpiriesRefreshed("org", cutoff);
  expect(await store.listDueOrganizations(cutoff, undefined, 10)).toEqual([]);
  expect(await store.listDueOrganizations(end, undefined, 10)).toEqual(["org"]);
});
