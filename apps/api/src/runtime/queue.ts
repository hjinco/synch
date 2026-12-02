import { readPolarProductIdsByPlanId } from "../billing/adapters/outbound/product-ids";
import {
	readCloudflareProfile,
	readVersionHistoryRetentionDays,
	type CloudflareRuntimeEnv,
} from "../config/cloudflare";
import { isCommunityEdition } from "../config/deployment-profile";
import { createSubscriptionService } from "../composition/features/create-subscription-feature";
import { createVaultPurgeService } from "../composition/features/create-vault-feature";
import { CoordinatorVaultPolicyWriter } from "../subscription/adapters/outbound/coordinator-vault-policy-writer";
import { SubscriptionPolicyRefreshConsumer } from "../subscription/adapters/inbound/queue/subscription-policy-refresh-consumer";
import { VaultPurgeConsumer } from "../vault/adapters/inbound/queue/purge-consumer";
import { VaultRetentionEmailConsumer } from "../vault/adapters/inbound/queue/retention-email-consumer";
import { DrizzleVaultStore } from "../vault/adapters/outbound/drizzle-vault-store";
import { EmailRetentionNotificationSender } from "../vault/adapters/outbound/email-retention-notification-sender";
import { CloudflareVaultRetentionEmailQueue } from "../vault/adapters/outbound/retention-queue";
import { createDb } from "../db/client";
import type { SubscriptionPolicyRefreshMessage } from "../subscription/application";
import { CoordinatorProxyRepository } from "../sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import type {
	VaultPurgeMessage,
	VaultRetentionEmailMessage,
} from "../vault/application";

export type QueueMessage =
	| VaultPurgeMessage
	| SubscriptionPolicyRefreshMessage
	| VaultRetentionEmailMessage;

export function createQueueConsumer(env: CloudflareRuntimeEnv): QueueConsumer {
	const profile = readCloudflareProfile(env);
	const db = createDb(env.DB);
	const coordinatorProxyRepository = new CoordinatorProxyRepository(env.SYNC_COORDINATOR);
	const vaults = new DrizzleVaultStore(db);
	const subscriptions = createSubscriptionService(db, {
		selfHosted: isCommunityEdition(profile),
		selfHostedVersionHistoryRetentionDays: readVersionHistoryRetentionDays(env),
		productIdsByPlanId: readPolarProductIdsByPlanId(env),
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
