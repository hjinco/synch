import type { InactiveVaultPurgeQueue, VaultInactivityNotice, VaultPurgeMessage, VaultPurgeQueue } from "../../../server/modules/vault";

export type InactiveVaultPurgeInput = {
	vaultId: string;
	notice: VaultInactivityNotice;
};

export class CloudflareVaultPurgeQueue implements VaultPurgeQueue, InactiveVaultPurgeQueue {
	constructor(private readonly queue: Queue<VaultPurgeMessage>) {}

	async enqueueVaultPurge(vaultId: string): Promise<void> {
		await this.queue.send({ type: "vault_purge", vaultId });
	}

	async enqueueInactiveVaultPurge(
		input: InactiveVaultPurgeInput,
	): Promise<void> {
		await this.queue.send({
			type: "vault_purge",
			reason: "inactivity",
			...input,
		});
	}
}
