import type { QueueDelivery } from "../../../platform/queue";
import type { RefreshOrganizationPolicy } from "../refresh-organization-policy";
import type { SubscriptionPolicyRefreshMessage } from "../subscription-policy-refresh-message";

export class SubscriptionPolicyRefreshConsumer {
	constructor(
		private readonly refreshOrganizationPolicyService: RefreshOrganizationPolicy,
	) {}

	async handleMessage(message: QueueDelivery<SubscriptionPolicyRefreshMessage>): Promise<void> {
		const body = message.body;
		if (
			body?.type !== "subscription_policy_refresh" ||
			!body.organizationId.trim()
		) {
			message.ack();
			return;
		}

		try {
			await this.refreshOrganizationPolicyService.refreshOrganizationPolicy(body.organizationId);
			message.ack();
		} catch {
			message.retry();
		}
	}
}
