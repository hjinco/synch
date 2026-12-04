import type { SubscriptionPolicyReader } from "../subscription";
import type { VaultStore } from "./vault-store";
import type { VaultPurgeQueue } from "./vault-purge-queue";
import { createVault } from "./create-vault";
import { deleteVault } from "./delete-vault";
import { userCanAccessVault, userCanManageVault, getAccessibleVault, listVaults } from "./access";
import { getVaultBootstrap, replacePasswordWrapper } from "./keys";

export type VaultDependencies = {
	store: VaultStore;
	policyReader: SubscriptionPolicyReader;
	purgeQueue: VaultPurgeQueue;
	canCreateInOrganization?: (userId: string, organizationId: string) => Promise<boolean>;
};

export function createVaultOperations(deps: VaultDependencies) {
	return {
		createVault: createVault.bind(null, deps),
		deleteVault: deleteVault.bind(null, deps),
		userCanAccessVault: userCanAccessVault.bind(null, deps),
		userCanManageVault: userCanManageVault.bind(null, deps),
		getAccessibleVault: getAccessibleVault.bind(null, deps),
		listVaults: listVaults.bind(null, deps),
		getVaultBootstrap: getVaultBootstrap.bind(null, deps),
		replacePasswordWrapper: replacePasswordWrapper.bind(null, deps),
	};
}

export type VaultService = ReturnType<typeof createVaultOperations>;
