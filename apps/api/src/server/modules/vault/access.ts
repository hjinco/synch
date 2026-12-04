import { canAccessVault, canManageVault } from "./policy";
import type { VaultListOptions, VaultRecord } from "./vault-types";
import type { VaultDependencies } from "./vault-service";

export async function userCanAccessVault(deps: VaultDependencies, userId: string, vaultId: string): Promise<boolean> {
	const facts = await deps.store.readVaultAuthorizationFacts(
		userId,
		vaultId,
	);
	return canAccessVault(facts);
}

export async function userCanManageVault(deps: VaultDependencies, userId: string, vaultId: string): Promise<boolean> {
	const facts = await deps.store.readVaultAuthorizationFacts(
		userId,
		vaultId,
	);
	return canManageVault(facts);
}

export async function getAccessibleVault(deps: VaultDependencies, userId: string, vaultId: string): Promise<VaultRecord | null> {
	return await deps.store.readAccessibleVaultForUser(userId, vaultId);
}

export async function listVaults(
	deps: VaultDependencies,
	userId: string,
	options: VaultListOptions = {},
): Promise<VaultRecord[]> {
	return await deps.store.listVaultsForUser(userId, options);
}
