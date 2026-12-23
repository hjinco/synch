import { type StatusDependencies, readOrganizationBillingStatus } from "./status";
import type { BillingProvider } from "./provider";
import type { BillingAccountStore } from "./storage/contracts";
import type { SubscriptionBillingInterval, SubscriptionPlanId } from "../subscription";
import { isCheckoutPlanId } from "./policy";
import type { CheckoutResult } from "./types";
import { BillingApplicationError } from "./errors";
import { requireBillingManager } from "./membership";

type CheckoutDependencies = StatusDependencies & {
  accountStore: BillingAccountStore;
  provider: Pick<BillingProvider, "createCheckout">;
};

export async function createCheckout(
  deps: CheckoutDependencies,
  input: {
    userId: string;
    organizationId?: string;
    email: string;
    planId: SubscriptionPlanId;
    billingInterval?: SubscriptionBillingInterval;
  },
): Promise<CheckoutResult> {
  const billingInterval = input.billingInterval ?? "monthly";
  const organizationId = await requireBillingManager(deps, input.userId, input.organizationId);
  if (!isCheckoutPlanId(input.planId)) {
    throw new BillingApplicationError("plan_not_available");
  }

  const planId = input.planId;
  const productId = deps.config.productIdsByPlanId?.[planId]?.[billingInterval];
  if (!productId) {
    throw new Error(`Polar product ID is not configured for ${planId} ${billingInterval}`);
  }

  const billingStatus = await readOrganizationBillingStatus(deps, organizationId);
  if (billingStatus.active) {
    throw new BillingApplicationError("subscription_already_active");
  }

  return await deps.provider.createCheckout({
    planId,
    billingInterval,
    productId,
    organizationId,
    polarCustomerId: await deps.accountStore.readOrganizationPolarCustomerId(organizationId),
    userId: input.userId,
    email: input.email,
  });
}
