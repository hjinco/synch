import type {
	OrganizationSubscriptionStatus,
	PolarSubscriptionUpsertInput,
} from "../types";

export interface BillingSubscriptionStore {
	readOrganizationSubscriptionStatuses(
		organizationId: string,
	): Promise<OrganizationSubscriptionStatus[]>;
	upsertPolarSubscription(input: PolarSubscriptionUpsertInput): Promise<boolean>;
}

export interface BillingAccountStore {
	readDefaultOrganizationIdForUser(userId: string): Promise<string | null>;
	readOrganizationRoleForUser(
		userId: string,
		organizationId: string,
	): Promise<string | null>;
	readOrganizationPolarCustomerId(organizationId: string): Promise<string | null>;
}
