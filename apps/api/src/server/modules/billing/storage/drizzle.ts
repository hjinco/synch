import { and, desc, eq, sql } from "drizzle-orm";

import type { AppDb } from "../../../db/client";
import { readDefaultOrganizationIdForUser } from "../../../db/default-organization";
import * as schema from "../../../db/d1";
import type { OrganizationSubscriptionStatus, PolarSubscriptionUpsertInput } from "../types";
import type { BillingAccountStore, BillingSubscriptionStore } from "./contracts";

export class DrizzleBillingStore implements BillingAccountStore, BillingSubscriptionStore {
  constructor(private readonly db: AppDb) {}

  readDefaultOrganizationIdForUser(userId: string): Promise<string | null> {
    return readDefaultOrganizationIdForUser(this.db, userId);
  }

  async readOrganizationRoleForUser(
    userId: string,
    organizationId: string,
  ): Promise<string | null> {
    const rows = await this.db
      .select({
        role: schema.member.role,
      })
      .from(schema.member)
      .where(
        and(eq(schema.member.userId, userId), eq(schema.member.organizationId, organizationId)),
      )
      .limit(1);

    return rows[0]?.role ?? null;
  }

  async readOrganizationSubscriptionStatuses(
    organizationId: string,
  ): Promise<OrganizationSubscriptionStatus[]> {
    return await this.db
      .select({
        productId: schema.polarSubscription.productId,
        polarSubscriptionId: schema.polarSubscription.polarSubscriptionId,
        status: schema.polarSubscription.status,
        periodEnd: schema.polarSubscription.periodEnd,
        cancelAtPeriodEnd: schema.polarSubscription.cancelAtPeriodEnd,
        updatedAt: schema.polarSubscription.updatedAt,
      })
      .from(schema.polarSubscription)
      .where(eq(schema.polarSubscription.organizationId, organizationId))
      .orderBy(desc(schema.polarSubscription.updatedAt))
      .limit(10);
  }

  async readOrganizationPolarCustomerId(organizationId: string): Promise<string | null> {
    const rows = await this.db
      .select({
        polarCustomerId: schema.organization.polarCustomerId,
      })
      .from(schema.organization)
      .where(eq(schema.organization.id, organizationId))
      .limit(1);

    return rows[0]?.polarCustomerId ?? null;
  }

  async upsertPolarSubscription(input: PolarSubscriptionUpsertInput): Promise<boolean> {
    // A final or redelivered webhook may outlive the organization. Select
    // from it inside the batch so a late delivery cannot recreate billing.
    const now = Date.now();
    const upsertSubscription = this.db
      .insert(schema.polarSubscription)
      .select(sql`select ${input.id}, ${input.productId}, id, ${input.polarCustomerId},
				${input.polarSubscriptionId}, ${input.polarCheckoutId}, ${input.status},
				${input.periodStart?.getTime() ?? null}, ${input.periodEnd?.getTime() ?? null},
				${Number(input.cancelAtPeriodEnd)}, ${now}, ${now}, 0
				from organization where id = ${input.organizationId}`)
      .onConflictDoUpdate({
        target: schema.polarSubscription.polarSubscriptionId,
        set: {
          productId: input.productId,
          organizationId: input.organizationId,
          polarCustomerId: input.polarCustomerId,
          polarCheckoutId: input.polarCheckoutId,
          status: input.status,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          cancelAtPeriodEnd: input.cancelAtPeriodEnd,
          updatedAt: new Date(),
          expiryRefreshed: false,
        },
      });

    const bindCustomer = this.db
      .update(schema.organization)
      .set({ polarCustomerId: input.polarCustomerId })
      .where(eq(schema.organization.id, input.organizationId));

    // organization.polarCustomerId is unique. If another organization already
    // owns it, roll back the subscription write too instead of granting access.
    const [, bound] = await this.db.batch([
      upsertSubscription,
      bindCustomer.returning({ id: schema.organization.id }),
    ]);
    return bound.length > 0;
  }
}
