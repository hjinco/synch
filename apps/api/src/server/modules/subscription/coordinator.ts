import type { SubscriptionPlanPolicy } from "./policy";
import type { VaultPolicyWriter } from "./refresh";

export type VaultPolicyTransport = {
	applyVaultPolicy(
		vaultId: string,
		limits: SubscriptionPlanPolicy["limits"],
	): Promise<Response>;
};

export class CoordinatorVaultPolicyWriter implements VaultPolicyWriter {
	constructor(private readonly coordinator: VaultPolicyTransport) {}

	async applyVaultPolicy(
		vaultId: string,
		limits: SubscriptionPlanPolicy["limits"],
	): Promise<void> {
		const response = await this.coordinator.applyVaultPolicy(vaultId, limits);
		if (!response.ok) {
			throw new Error(
				`vault policy refresh failed for ${vaultId}: ${response.status}`,
			);
		}
	}
}
