import type { VaultKeyWrapperInput, VaultRecord } from "./vault-types";
import { VaultApplicationError } from "./vault-errors";
import type { VaultDependencies } from "./vault-service";

export async function createVault(
	deps: VaultDependencies,
	userId: string,
	name: string,
	initialWrapper: VaultKeyWrapperInput,
	selectedOrganizationId?: string,
): Promise<VaultRecord> {
	const organizationId = selectedOrganizationId ?? await deps.store.readDefaultOrganizationIdForUser(userId);
	if (!organizationId) {
		throw new VaultApplicationError("organization_required");
	}

	if (deps.canCreateInOrganization && !await deps.canCreateInOrganization(userId, organizationId)) throw new VaultApplicationError("forbidden");
	const policy = await deps.policyReader.readOrganizationPolicy(organizationId);
	const existingVaultCount =
		await deps.store.countVaultsForOrganization(organizationId);
	if (
		policy.limits.syncedVaults > 0 &&
		existingVaultCount >= policy.limits.syncedVaults
	) {
		throw new VaultApplicationError("vault_limit_exceeded", {
			planName: policy.name,
			limit: policy.limits.syncedVaults,
		});
	}

	if (
		await deps.store.vaultNameExistsForOrganization(
			organizationId,
			name,
		)
	) {
		throw new VaultApplicationError("vault_name_exists");
	}

	return await deps.store.createVaultForUser(
		userId,
		organizationId,
		name,
		initialWrapper,
		policy.limits.syncedVaults,
	);
}
