import type { VaultPurgeMessage } from "../../../server/features/vault/application/dto/queue-messages";
import type { VaultPurgeQueue, InactiveVaultPurgeQueue } from "../../../server/features/vault/application/ports/outbound/vault-purge-queue";
import type { VaultInactivityNotice } from "../../../server/features/vault/domain/types";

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
