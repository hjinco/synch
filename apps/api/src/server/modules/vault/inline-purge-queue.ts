import type { VaultPurgeQueue } from "./vault-purge-queue";
import type { PurgeVault } from "./purge-vault";

export class InlineVaultPurgeQueue implements VaultPurgeQueue {
	constructor(private readonly service: PurgeVault) {}

	async enqueueVaultPurge(vaultId: string): Promise<void> {
		await this.service.purgeVault(vaultId);
	}

}
