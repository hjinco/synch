import type { SubscriptionPolicyRefreshMessage } from "./subscription-policy-refresh-message";

export interface SubscriptionPolicyRefreshQueue {
	enqueueOrganizationPolicyRefresh(organizationId: string): Promise<void>;
}

export type { SubscriptionPolicyRefreshMessage };
