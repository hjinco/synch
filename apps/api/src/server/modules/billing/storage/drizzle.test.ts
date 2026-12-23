import { describe, expect, it } from "vitest";
import { createTestAccountDb } from "../../../../../test/helpers/account-db";
import * as schema from "../../../db/d1";
import type { PolarSubscriptionUpsertInput } from "../types";
import { DrizzleBillingStore } from "./drizzle";

async function setup() {
  const db = await createTestAccountDb();
  await db.insert(schema.organization).values(
    ["org-a", "org-b"].map((id) => ({
      id,
      name: id,
      slug: id,
      createdAt: new Date(),
    })),
  );
  return { db, store: new DrizzleBillingStore(db) };
}

function subscription(organizationId: string): PolarSubscriptionUpsertInput {
  return {
    id: `sub-${organizationId}`,
    productId: "starter-product",
    organizationId,
    polarCustomerId: "same-customer",
    polarSubscriptionId: `polar-sub-${organizationId}`,
    polarCheckoutId: null,
    status: "active",
    periodStart: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
  };
}

describe("DrizzleBillingStore", () => {
  it("ignores late subscription updates for a deleted organization", async () => {
    const { db, store } = await setup();
    expect(await store.upsertPolarSubscription(subscription("deleted"))).toBe(false);
    expect(await db.select().from(schema.polarSubscription)).toEqual([]);
  });

  it("keeps subscription webhooks idempotent", async () => {
    const { db, store } = await setup();
    await store.upsertPolarSubscription(subscription("org-a"));
    await store.upsertPolarSubscription({ ...subscription("org-a"), status: "canceled" });

    expect(await db.select().from(schema.polarSubscription)).toEqual([
      expect.objectContaining({ organizationId: "org-a", status: "canceled" }),
    ]);
    expect(await store.readOrganizationPolarCustomerId("org-a")).toBe("same-customer");
  });

  it("does not leave a subscription behind when its customer belongs to another organization", async () => {
    const { db, store } = await setup();
    await store.upsertPolarSubscription(subscription("org-a"));

    await expect(store.upsertPolarSubscription(subscription("org-b"))).rejects.toThrow(
      "UNIQUE constraint failed: organization.polar_customer_id",
    );

    expect(await db.select().from(schema.polarSubscription)).toEqual([
      expect.objectContaining({ organizationId: "org-a", polarCustomerId: "same-customer" }),
    ]);
    expect(await store.readOrganizationPolarCustomerId("org-b")).toBeNull();
  });
});
