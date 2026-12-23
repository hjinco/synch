import { type MembershipDependencies, readMembership } from "./membership";
import type { BillingApplicationConfig, BillingStatus } from "./types";
import type { BillingSubscriptionStore } from "./storage/contracts";
import { subscriptionAccess, type SubscriptionPlanId } from "../subscription";
import { isBillingManagerRole } from "./policy";

export type StatusDependencies = {
  subscriptionStore: Pick<BillingSubscriptionStore, "readOrganizationSubscriptionStatuses">;
  config: Pick<BillingApplicationConfig, "productIdsByPlanId">;
};

type OrganizationBillingStatus = Omit<BillingStatus, "canManageBilling">;

export async function readOrganizationBillingStatus(
  deps: StatusDependencies,
  organizationId: string,
): Promise<OrganizationBillingStatus> {
  const subscriptions =
    await deps.subscriptionStore.readOrganizationSubscriptionStatuses(organizationId);
  const now = Date.now();
  const activeSubscription = subscriptions
    .map((subscription) => ({
      subscription,
      access: subscriptionAccess(subscription, deps.config, now),
    }))
    .find(({ access }) => access !== null);
  const subscription = activeSubscription?.subscription ?? subscriptions[0];
  const planId: SubscriptionPlanId = activeSubscription?.access?.planId ?? "free";
  return {
    planId,
    billingInterval: activeSubscription?.access?.billingInterval ?? null,
    active: activeSubscription !== undefined,
    status: subscription?.status ?? "none",
    cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
    periodEnd: subscription?.periodEnd?.toISOString() ?? null,
  };
}

export async function readBillingStatus(
  deps: StatusDependencies & MembershipDependencies,
  userId: string,
  selectedOrganizationId?: string,
): Promise<BillingStatus> {
  const { organizationId, role } = await readMembership(deps, userId, selectedOrganizationId);
  return {
    ...(await readOrganizationBillingStatus(deps, organizationId)),
    canManageBilling: isBillingManagerRole(role),
    ...(deps.config.productIdsByPlanId?.plus
      ? {
          availablePlusIntervals: (["monthly", "annual"] as const).filter(
            (interval) => deps.config.productIdsByPlanId?.plus?.[interval],
          ),
        }
      : {}),
  };
}
