import type { SubscriptionPolicyData } from "./subscription-policy-data";

export interface SubscriptionPolicyDataReader {
	readOrganizationPolicyData(
		organizationId: string,
	): Promise<SubscriptionPolicyData>;
}
