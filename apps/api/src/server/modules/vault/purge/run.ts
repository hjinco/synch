import type { VaultLifecycleStore } from "../storage/contracts";

export type PurgeStore = Pick<
	VaultLifecycleStore,
	"markVaultPurgeRunning" | "hardDeleteVault" | "markVaultPurgeFailed"
>;

export type PurgeVault = Pick<VaultPurgeService, "purgeVault">;

export class VaultPurgeService {
	constructor(
		private readonly store: PurgeStore,
		private readonly coordinator: { purgeVault(vaultId: string): Promise<void> },
	) {}

	async purgeVault(vaultId: string): Promise<void> {
		await this.store.markVaultPurgeRunning(vaultId);
		try {
			await this.coordinator.purgeVault(vaultId);
			await this.store.hardDeleteVault(vaultId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.store.markVaultPurgeFailed(vaultId, message);
			throw error;
		}
	}
}
