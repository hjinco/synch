import type { SubscriptionPlanPolicy } from "./subscription-policy";

export interface SubscriptionPolicyReader {
	readOrganizationPolicy(organizationId: string): Promise<SubscriptionPlanPolicy>;
}
