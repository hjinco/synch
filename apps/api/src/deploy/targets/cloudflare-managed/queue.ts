import { createVaultPurgeService } from "../../../server/composition/features/create-vault-feature";
import { CoordinatorProxyRepository } from "../../../server/features/sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import { readPolarProductIdsByPlanId } from "../../../server/modules/billing/managed";
import type { SubscriptionPolicyRefreshMessage } from "../../../server/modules/subscription";
import { CoordinatorVaultPolicyWriter, SubscriptionPolicyRefreshConsumer } from "../../../server/modules/subscription";
import type {
	VaultPurgeMessage,
	VaultRetentionEmailMessage,
} from "../../../server/modules/vault";
import { DrizzleVaultStore, EmailRetentionNotificationSender, VaultPurgeConsumer, VaultRetentionEmailConsumer } from "../../../server/modules/vault";
import { managedPolicy } from "../../editions/managed";
import { createDb } from "../../runtimes/cloudflare/app-db";
import { CloudflareVaultRetentionEmailQueue } from "../../runtimes/cloudflare/retention-queue";
import type { ManagedEnv } from "./config";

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
	VaultRetentionEmailMessage
};
