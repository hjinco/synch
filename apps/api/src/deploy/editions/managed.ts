import type { AppDb } from "../../server/db/client";
import type { AppDependencies } from "../../server/http/app";
import type { BillingApplicationConfig } from "../../server/modules/billing";
import { mapBillingApplicationError, registerBillingRoutes } from "../../server/modules/billing";
import {
  createBillingOperations,
  createPolarWebhookPlugin,
  DrizzleBillingStore,
  PolarBillingProvider,
} from "../../server/modules/billing/managed";
import type { SubscriptionProductIdsByPlanId } from "../../server/modules/subscription";
import {
  DrizzleSubscriptionPolicyDataReader,
  SubscriptionService,
} from "../../server/modules/subscription";

export const managedAuth = { signUpAccess: "open", emailVerification: "required" } as const;

export function managedPolicy(db: AppDb, productIdsByPlanId: SubscriptionProductIdsByPlanId) {
  return new SubscriptionService({
    productIdsByPlanId,
    dataReader: new DrizzleSubscriptionPolicyDataReader(db),
  });
}

export function managedBilling(db: AppDb, billing: BillingApplicationConfig) {
  const store = new DrizzleBillingStore(db);
  const provider = new PolarBillingProvider(billing);
  const service = createBillingOperations({
    accountStore: store,
    subscriptionStore: store,
    provider,
    config: billing,
  });
  const authPlugin = createPolarWebhookPlugin(billing, store);
  const routes: NonNullable<AppDependencies["routes"]> = {
    register: (app, context) => registerBillingRoutes(app, { ...context, billingService: service }),
    mapError: mapBillingApplicationError,
  };
  return { routes, authPlugins: authPlugin ? [authPlugin] : [] };
}
