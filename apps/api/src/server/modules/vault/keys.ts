import type { VaultBootstrapRecord, VaultKeyEnvelope, VaultKeyWrapperRecord } from "./vault-types";
import { VaultApplicationError } from "./vault-errors";
import type { VaultDependencies } from "./vault-service";
import { userCanAccessVault } from "./access";

export async function getVaultBootstrap(deps: VaultDependencies, userId: string, vaultId: string): Promise<VaultBootstrapRecord> {
	const bootstrap = await deps.store.readVaultBootstrapForUser(userId, vaultId);
	if (!bootstrap) {
		throw new VaultApplicationError("forbidden");
	}

	return bootstrap;
}

export async function replacePasswordWrapper(
	deps: VaultDependencies,
	userId: string,
	vaultId: string,
	envelope: VaultKeyEnvelope,
): Promise<VaultKeyWrapperRecord> {
	if (!(await userCanAccessVault(deps, userId, vaultId))) {
		throw new VaultApplicationError("forbidden");
	}
	const vault = await deps.store.readAccessibleVaultForUser(userId, vaultId);
	if (!vault || envelope.keyVersion !== vault.activeKeyVersion || (envelope.version === 2 && (envelope.binding?.userId !== userId || envelope.binding?.vaultId !== vaultId))) throw new VaultApplicationError("forbidden");

	return await deps.store.upsertPasswordWrapperForUser(
		userId,
		vaultId,
		envelope,
	);
}
