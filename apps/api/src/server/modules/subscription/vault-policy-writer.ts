import type { SubscriptionPlanPolicy } from "./subscription-policy";

export interface VaultPolicyWriter {
	applyVaultPolicy(
		vaultId: string,
		limits: SubscriptionPlanPolicy["limits"],
	): Promise<void>;
}
