import type { VaultRetentionEmailMessage } from "../../../server/features/vault/application/dto/queue-messages";
import type { RetentionEmailQueue } from "../../../server/features/vault/application/ports/outbound/retention-email-queue";
import type { VaultInactivityNotice } from "../../../server/features/vault/domain/types";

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
