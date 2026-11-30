import type { AppDb } from "../../db/client";
import { DrizzleSubscriptionPolicyDataReader } from "../../subscription/adapters/outbound/drizzle-subscription-policy-data-reader";
import { SubscriptionService, type SubscriptionServiceConfig } from "../../subscription/application/services/subscription-service";

export function createSubscriptionService(db: AppDb, config: Omit<SubscriptionServiceConfig, "dataReader">) {
	return new SubscriptionService({ ...config, dataReader: new DrizzleSubscriptionPolicyDataReader(db) });
}
