import { readPolarProductIdsByPlanId } from "../../../server/modules/billing/managed";
import type { SubscriptionPolicyRefreshMessage } from "../../../server/modules/subscription";
import {
  CoordinatorVaultPolicyWriter,
  DrizzleSubscriptionExpiryStore,
  createPolicyRefresh,
  SubscriptionPolicyRefreshConsumer,
} from "../../../server/modules/subscription";
import { CoordinatorClient } from "../../../server/modules/sync";
import type { VaultRetentionEmailMessage } from "../../../server/modules/vault";
import {
  createVaultStore,
  EmailRetentionNotificationSender,
  VaultRetentionEmailConsumer,
} from "../../../server/modules/vault";
import { managedPolicy } from "../../editions/managed";
import { createDb } from "../../runtimes/cloudflare/app-db";
import type { ManagedEnv } from "./config";

export type QueueMessage = SubscriptionPolicyRefreshMessage | VaultRetentionEmailMessage;

export function createQueueConsumer(env: ManagedEnv): QueueConsumer {
  const db = createDb(env.DB);
  const coordinatorClient = new CoordinatorClient(env.SYNC_COORDINATOR);
  const vaults = createVaultStore(db);
  const subscriptions = createPolicyRefresh(
    managedPolicy(db, readPolarProductIdsByPlanId(env)),
    vaults,
    new CoordinatorVaultPolicyWriter(coordinatorClient),
    new DrizzleSubscriptionExpiryStore(db),
  );
  return new QueueConsumer(
    new SubscriptionPolicyRefreshConsumer(subscriptions),
    new VaultRetentionEmailConsumer(
      new EmailRetentionNotificationSender(env.EMAIL, env.AUTH_EMAIL_FROM),
    ),
  );
}

class QueueConsumer {
  constructor(
    private readonly policyRefreshConsumer: SubscriptionPolicyRefreshConsumer,
    private readonly retentionEmailConsumer: VaultRetentionEmailConsumer,
  ) {}

  async handleBatch(batch: MessageBatch<QueueMessage>): Promise<void> {
    for (const message of batch.messages) {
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
