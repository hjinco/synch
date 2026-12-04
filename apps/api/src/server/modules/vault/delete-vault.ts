import type { VaultPurgeResult } from "./types";
import { VaultApplicationError } from "./errors";
import { canManageVault } from "./policy";
import type { VaultStore } from "./storage/contracts";
import type { VaultPurgeQueue } from "./purge/queue";

type DeleteDependencies = {
	store: Pick<
		VaultStore,
		"readVaultAuthorizationFacts" | "markVaultDeletionQueued" | "markVaultDeletionQueueFailed"
	>;
	purgeQueue: VaultPurgeQueue;
};

export async function deleteVault(
	deps: DeleteDependencies,
	userId: string,
	vaultId: string,
): Promise<VaultPurgeResult> {
	if (!canManageVault(await deps.store.readVaultAuthorizationFacts(userId, vaultId))) {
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
