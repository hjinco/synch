import type { VaultPurgeResult } from "./vault-types";
import { VaultApplicationError } from "./vault-errors";
import type { VaultDependencies } from "./vault-service";
import { userCanManageVault } from "./access";

export async function deleteVault(deps: VaultDependencies, userId: string, vaultId: string): Promise<VaultPurgeResult> {
	if (!(await userCanManageVault(deps, userId, vaultId))) {
		throw new VaultApplicationError("forbidden");
	}

	await deps.store.markVaultDeletionQueued(vaultId);
	try {
		await deps.purgeQueue.enqueueVaultPurge(vaultId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await deps.store.markVaultDeletionQueueFailed(vaultId, message);
		throw error;
	}

	return { vaultId, deletionStatus: "queued" };
}
