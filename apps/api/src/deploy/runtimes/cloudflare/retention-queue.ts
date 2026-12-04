import type { RetentionEmailQueue, VaultInactivityNotice, VaultRetentionEmailMessage } from "../../../server/modules/vault";

export type { VaultInactivityNotice };

export class CloudflareVaultRetentionEmailQueue
	implements RetentionEmailQueue
{
	constructor(private readonly queue: Queue<VaultRetentionEmailMessage>) {}

	async enqueueDeletionNotice(input: {
		vaultId: string;
		deletedAt: number;
		notice: VaultInactivityNotice;
	}): Promise<void> {
		await this.queue.send({ type: "vault_retention_email", ...input });
	}
}
