import type { BillingApplicationConfig } from "./types";
import type { BillingAccountStore, BillingSubscriptionStore } from "./storage/contracts";
import type { BillingProvider } from "./provider";
import { createCheckout } from "./checkout";
import { changeSubscriptionPlan } from "./change-plan";
import { createCustomerPortalSession } from "./customer-portal";
import { readBillingStatus } from "./status";

type BillingDependencies = {
  accountStore: BillingAccountStore;
  subscriptionStore: BillingSubscriptionStore;
  provider: BillingProvider;
  config: BillingApplicationConfig;
};

export function createBillingOperations(deps: BillingDependencies) {
  return {
    createCheckout: createCheckout.bind(null, deps),
    changeSubscriptionPlan: changeSubscriptionPlan.bind(null, deps),
    createCustomerPortalSession: createCustomerPortalSession.bind(null, deps),
    readBillingStatus: readBillingStatus.bind(null, deps),
  };
}

export type BillingService = ReturnType<typeof createBillingOperations>;
