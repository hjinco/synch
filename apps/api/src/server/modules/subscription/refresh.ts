import type { SubscriptionPlanPolicy } from "./policy";
import type { SubscriptionPolicyReader } from "./service";

export interface OrganizationVaultReader {
	listActiveVaultIdsForOrganization(organizationId: string): Promise<string[]>;
}

export interface VaultPolicyWriter {
	applyVaultPolicy(vaultId: string, limits: SubscriptionPlanPolicy["limits"]): Promise<void>;
}

export interface RefreshOrganizationPolicy {
	refreshOrganizationPolicy(organizationId: string): Promise<void>;
}

export type SubscriptionPolicyRefreshMessage = {
	type: "subscription_policy_refresh";
	organizationId: string;
};

export interface SubscriptionPolicyRefreshQueue {
	enqueueOrganizationPolicyRefresh(organizationId: string): Promise<void>;
}

export function createPolicyRefresh(
	policies: SubscriptionPolicyReader,
	vaults: OrganizationVaultReader,
	writer: VaultPolicyWriter,
): RefreshOrganizationPolicy {
	return {
		async refreshOrganizationPolicy(organizationId) {
			const policy = await policies.readOrganizationPolicy(organizationId);
			const ids = await vaults.listActiveVaultIdsForOrganization(organizationId);
			const results = await Promise.allSettled(
				ids.map(async (id) => writer.applyVaultPolicy(id, policy.limits)),
			);
			const failures = results.filter((result) => result.status === "rejected");
			if (failures.length) throw new Error(`failed to refresh policy for ${failures.length} vault`);
		},
	};
}
