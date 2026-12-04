import type {
	OrganizationSubscriptionStatus,
	PolarSubscriptionUpsertInput,
} from "./billing";

export interface BillingSubscriptionStore {
	readOrganizationSubscriptionStatuses(
		organizationId: string,
	): Promise<OrganizationSubscriptionStatus[]>;
	upsertPolarSubscription(input: PolarSubscriptionUpsertInput): Promise<void>;
}
