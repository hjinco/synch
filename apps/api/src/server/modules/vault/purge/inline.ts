import type { VaultPurgeQueue } from "./queue";
import type { PurgeVault } from "./run";

export class InlineVaultPurgeQueue implements VaultPurgeQueue {
	constructor(private readonly service: PurgeVault) {}

	async enqueueVaultPurge(vaultId: string): Promise<void> {
		await this.service.purgeVault(vaultId);
	}

}
