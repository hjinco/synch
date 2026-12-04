import type { VaultStore } from "./storage/contracts";
import type { VaultPurgeQueue } from "./purge/queue";
import { createVault, type CreateVaultDependencies } from "./create-vault";
import { deleteVault } from "./delete-vault";
import { getVaultBootstrap, replacePasswordWrapper } from "./keys/operations";

type Dependencies = Omit<CreateVaultDependencies, "store"> & {
	store: VaultStore;
	purgeQueue: VaultPurgeQueue;
};

export function createVaultOperations(deps: Dependencies) {
	const { store } = deps;
	return {
		createVault: createVault.bind(null, deps),
		deleteVault: deleteVault.bind(null, deps),
		getAccessibleVault: store.readAccessibleVaultForUser.bind(store),
		listVaults: store.listVaultsForUser.bind(store),
		getVaultBootstrap: getVaultBootstrap.bind(null, store),
		replacePasswordWrapper: replacePasswordWrapper.bind(null, store),
	};
}

export type VaultService = ReturnType<typeof createVaultOperations>;
