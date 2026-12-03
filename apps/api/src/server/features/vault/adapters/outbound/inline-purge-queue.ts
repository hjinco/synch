import type { VaultPurgeQueue } from "../../application/ports/outbound/vault-purge-queue";
import type { PurgeVault } from "../../application/ports/inbound/purge-vault";

export class InlineVaultPurgeQueue implements VaultPurgeQueue {
	constructor(private readonly service: PurgeVault) {}

	async enqueueVaultPurge(vaultId: string): Promise<void> {
		await this.service.purgeVault(vaultId);
	}

}
