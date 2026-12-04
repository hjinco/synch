import type { SubscriptionAccessReader } from "../subscription";
import type { BillingApplicationConfig } from "./billing";
import type { BillingAccountStore } from "./billing-account-store";
import type { BillingProvider } from "./billing-provider";
import type { BillingSubscriptionStore } from "./billing-subscription-store";
import { createCheckout } from "./checkout";
import { changeSubscriptionPlan } from "./change-plan";
import { createCustomerPortalSession } from "./customer-portal";
import { readBillingStatus } from "./status";

export type BillingServiceConfig = BillingApplicationConfig;

export type BillingDependencies = {
	accountStore: BillingAccountStore;
	subscriptionStore: BillingSubscriptionStore;
	provider: BillingProvider;
	subscriptionAccessReader: SubscriptionAccessReader;
	config: BillingServiceConfig;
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
