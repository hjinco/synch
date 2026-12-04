import type { CoordinatorPurgeWriter } from "./purge-writer";
import type { VaultLifecycleStore } from "./vault-lifecycle-store";

export type PurgeVault = Pick<VaultPurgeService, "purgeVault">;

export class VaultPurgeService {
	constructor(
		private readonly store: VaultLifecycleStore,
		private readonly coordinator: CoordinatorPurgeWriter,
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
