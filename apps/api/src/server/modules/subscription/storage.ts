import { and, desc, eq, gt, lte, sql } from "drizzle-orm";

import type { AppDb } from "../../db/client";
import * as schema from "../../db/d1";
import type { SubscriptionPolicyData } from "./policy";

export class DrizzleSubscriptionPolicyDataReader implements SubscriptionPolicyDataReader {
  constructor(private readonly db: AppDb) {}

  async readOrganizationPolicyData(organizationId: string): Promise<SubscriptionPolicyData> {
    const [subscriptions, organizations] = await this.db.batch([
      this.db
        .select({
          productId: schema.polarSubscription.productId,
          status: schema.polarSubscription.status,
          periodEnd: schema.polarSubscription.periodEnd,
        })
        .from(schema.polarSubscription)
        .where(eq(schema.polarSubscription.organizationId, organizationId))
        .orderBy(desc(schema.polarSubscription.periodEnd))
        .limit(10),
      this.db
        .select({
          syncedVaultsOverride: schema.organization.syncedVaultsOverride,
        })
        .from(schema.organization)
        .where(eq(schema.organization.id, organizationId))
        .limit(1),
    ]);

    return {
      subscriptions,
      organization: organizations[0]
        ? { syncedVaults: organizations[0].syncedVaultsOverride }
        : null,
    };
  }
}

export class DrizzleSubscriptionExpiryStore {
  constructor(private readonly db: AppDb) {}

  async listDueOrganizations(now: Date, after: string | undefined, limit: number) {
    const sub = schema.polarSubscription;
    const rows = await this.db
      .selectDistinct({ organizationId: sub.organizationId })
      .from(sub)
      .where(
        and(
          eq(sub.expiryRefreshed, false),
          lte(sub.periodEnd, now),
          after === undefined ? undefined : gt(sub.organizationId, after),
        ),
      )
      .orderBy(sub.organizationId)
      .limit(limit);
    return rows.map((row) => row.organizationId);
  }

  async markExpiriesRefreshed(organizationId: string, through: Date) {
    const sub = schema.polarSubscription;
    // Preserve billing update order and leave concurrent subscription changes pending.
    await this.db
      .update(sub)
      .set({ expiryRefreshed: true, updatedAt: sql`${sub.updatedAt}` })
      .where(
        and(
          eq(sub.organizationId, organizationId),
          eq(sub.expiryRefreshed, false),
          lte(sub.periodEnd, through),
          lte(sub.updatedAt, through),
        ),
      );
  }
}

export interface SubscriptionPolicyDataReader {
  readOrganizationPolicyData(organizationId: string): Promise<SubscriptionPolicyData>;
}
