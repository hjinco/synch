import type {
  SubscriptionPolicyRefreshMessage,
  SubscriptionPolicyRefreshQueue,
} from "../../../server/modules/subscription";

export class CloudflareSubscriptionPolicyRefreshQueue implements SubscriptionPolicyRefreshQueue {
  constructor(private readonly queue: Queue<SubscriptionPolicyRefreshMessage>) {}

  async enqueueOrganizationPolicyRefresh(organizationId: string): Promise<void> {
    await this.queue.send({
      type: "subscription_policy_refresh",
      organizationId,
    });
  }
}
