import { BillingApplicationService } from "../../server/features/billing/application/services/billing-service";
import { DrizzleBillingStore } from "../../server/features/billing/adapters/outbound/drizzle-billing-store";
import { PolarBillingProvider } from "../../server/features/billing/adapters/outbound/polar-provider";
import { createPolarWebhookPlugin } from "../../server/features/billing/adapters/inbound/better-auth/polar-webhook-plugin";
import { SubscriptionService, type SubscriptionServiceConfig } from "../../server/features/subscription/application/services/subscription-service";
import { DrizzleSubscriptionPolicyDataReader } from "../../server/features/subscription/adapters/outbound/drizzle-subscription-policy-data-reader";
import type { AppDb } from "../../server/db/client";
import type { BillingApplicationConfig } from "../../server/features/billing/application";
import { registerBillingRoutes } from "../../server/features/billing/adapters/inbound/http/routes";
import { mapBillingApplicationError } from "../../server/features/billing/adapters/inbound/http/error-mapper";
import type { AppDependencies } from "../../server/http/app";
import type { SubscriptionProductIdsByPlanId, SubscriptionAccessReader } from "../../server/features/subscription/application";

export const managedAuth = { signUpAccess: "open", emailVerification: "required" } as const;

export function managedPolicy(
	db: AppDb,
	productIdsByPlanId: SubscriptionProductIdsByPlanId,
	refresh?: Required<Pick<SubscriptionServiceConfig, "vaultReader" | "vaultPolicyWriter">>,
) {
	return new SubscriptionService({
		productIdsByPlanId,
		dataReader: new DrizzleSubscriptionPolicyDataReader(db),
		...refresh,
	});
}

export function managedBilling(db: AppDb, policy: SubscriptionAccessReader, billing: BillingApplicationConfig) {
	const store = new DrizzleBillingStore(db);
	const provider = new PolarBillingProvider(billing);
	const service = new BillingApplicationService(store, store, provider, policy, billing);
	const authPlugin = createPolarWebhookPlugin(billing, store);
	const routes: NonNullable<AppDependencies["routes"]> = {
		register: (app, context) => registerBillingRoutes(app, { ...context, billingService: service }),
		mapError: mapBillingApplicationError,
	};
	return { routes, authPlugins: authPlugin ? [authPlugin] : [] };
}
