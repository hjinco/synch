import type { CheckoutResult, CustomerPortalResult, PolarSubscriptionUpsertInput } from "./types";
import type { PaidSubscriptionPlanId, SubscriptionBillingInterval } from "../subscription";

export interface BillingProvider {
  createCheckout(input: {
    planId: PaidSubscriptionPlanId;
    billingInterval: SubscriptionBillingInterval;
    productId: string;
    organizationId: string;
    /** Existing customer bound to this organization, including legacy user-based IDs. */
    polarCustomerId?: string | null;
    userId: string;
    email: string;
  }): Promise<CheckoutResult>;
  updateSubscriptionProduct(input: {
    organizationId: string;
    polarSubscriptionId: string;
    productId: string;
  }): Promise<PolarSubscriptionUpsertInput>;
  createCustomerPortalSession(input: {
    polarCustomerId: string;
    returnUrl: string;
  }): Promise<CustomerPortalResult>;
}
