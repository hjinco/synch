import { readPolarProductIdsByPlanId } from "../../../server/features/billing/adapters/outbound/product-ids";
import type { ManagedEnv } from "./config";
import { managedPolicy } from "../../editions/managed";
import { createVaultPurgeService } from "../../../server/composition/features/create-vault-feature";
import { CoordinatorVaultPolicyWriter } from "../../../server/features/subscription/adapters/outbound/coordinator-vault-policy-writer";
import { SubscriptionPolicyRefreshConsumer } from "../../../server/features/subscription/adapters/inbound/queue/subscription-policy-refresh-consumer";
import { VaultPurgeConsumer } from "../../../server/features/vault/adapters/inbound/queue/purge-consumer";
import { VaultRetentionEmailConsumer } from "../../../server/features/vault/adapters/inbound/queue/retention-email-consumer";
import { DrizzleVaultStore } from "../../../server/features/vault/adapters/outbound/drizzle-vault-store";
import { EmailRetentionNotificationSender } from "../../../server/features/vault/adapters/outbound/email-retention-notification-sender";
import { CloudflareVaultRetentionEmailQueue } from "../../runtimes/cloudflare/retention-queue";
import { createDb } from "../../runtimes/cloudflare/app-db";
import type { SubscriptionPolicyRefreshMessage } from "../../../server/features/subscription/application";
import { CoordinatorProxyRepository } from "../../../server/features/sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import type {
	VaultPurgeMessage,
	VaultRetentionEmailMessage,
} from "../../../server/features/vault/application";

export type QueueMessage =
	| VaultPurgeMessage
	| SubscriptionPolicyRefreshMessage
	| VaultRetentionEmailMessage;

export function createQueueConsumer(env: ManagedEnv): QueueConsumer {
	const db = createDb(env.DB);
	const coordinatorProxyRepository = new CoordinatorProxyRepository(env.SYNC_COORDINATOR);
	const vaults = new DrizzleVaultStore(db);
	const subscriptions = managedPolicy(db, readPolarProductIdsByPlanId(env), {
		vaultReader: vaults,
		vaultPolicyWriter: new CoordinatorVaultPolicyWriter(coordinatorProxyRepository),
	});
	const notifications = env.RETENTION_NOTIFICATION_QUEUE
		? new CloudflareVaultRetentionEmailQueue(env.RETENTION_NOTIFICATION_QUEUE)
		: undefined;

	return new QueueConsumer(
		new VaultPurgeConsumer(createVaultPurgeService(vaults, coordinatorProxyRepository), notifications),
		new SubscriptionPolicyRefreshConsumer(subscriptions),
		new VaultRetentionEmailConsumer(new EmailRetentionNotificationSender(env.EMAIL, env.AUTH_EMAIL_FROM)),
	);
}

export class QueueConsumer {
	constructor(
		private readonly vaultPurgeConsumer: VaultPurgeConsumer,
		private readonly policyRefreshConsumer: SubscriptionPolicyRefreshConsumer,
		private readonly retentionEmailConsumer: VaultRetentionEmailConsumer,
	) {}

	async handleBatch(batch: MessageBatch<QueueMessage>): Promise<void> {
		for (const message of batch.messages) {
			if (isQueueMessage(message, "vault_purge")) {
				await this.vaultPurgeConsumer.handleMessage(message);
				continue;
			}
			if (isQueueMessage(message, "subscription_policy_refresh")) {
				await this.policyRefreshConsumer.handleMessage(message);
				continue;
			}
			if (isQueueMessage(message, "vault_retention_email")) {
				await this.retentionEmailConsumer.handleMessage(message);
				continue;
			}

			message.ack();
		}
	}
}

function isQueueMessage<T extends QueueMessage["type"]>(
	message: Message<QueueMessage>,
	type: T,
): message is Message<Extract<QueueMessage, { type: T }>> {
	return message.body?.type === type;
}

export type {
	SubscriptionPolicyRefreshMessage,
	VaultPurgeMessage,
	VaultRetentionEmailMessage,
};
