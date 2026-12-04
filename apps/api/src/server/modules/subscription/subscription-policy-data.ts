import type {
	SubscriptionRecord,
	SubscriptionPlanLimitOverrides,
} from "./policy";

export type SubscriptionPolicyData = {
	subscriptions: SubscriptionRecord[];
	organization: SubscriptionPlanLimitOverrides | null;
};
