import { logServerError } from "../../platform/logging";
import type { SubscriptionBillingInterval, SubscriptionPlanId } from "../subscription";
import { isAnnualToMonthlyDowngrade, isChangeableSubscriptionStatus, isCheckoutPlanId } from "./policy";
import type { BillingStatus } from "./billing";
import { BillingApplicationError } from "./billing-errors";
import type { BillingDependencies } from "./billing-service";
import { requireBillingManager } from "./membership";
import { readOrganizationBillingStatus } from "./status";

export async function changeSubscriptionPlan(deps: BillingDependencies, input: {
	userId: string;
	organizationId?: string;
	planId: SubscriptionPlanId;
	billingInterval: SubscriptionBillingInterval;
}): Promise<BillingStatus> {
	const organizationId = await requireBillingManager(deps, input.userId, input.organizationId);
	if (!isCheckoutPlanId(input.planId)) {
		throw new BillingApplicationError("plan_not_available");
	}

	const planId = input.planId;
	const productId =
		deps.config.productIdsByPlanId?.[planId]?.[input.billingInterval];
	if (!productId) {
		throw new Error(
			`Polar product ID is not configured for ${planId} ${input.billingInterval}`,
		);
	}

	const subscriptions =
		await deps.subscriptionStore.readOrganizationSubscriptionStatuses(
			organizationId,
		);
	const current = subscriptions
		.map((subscription) => ({
			subscription,
			access: deps.subscriptionAccessReader.readSubscriptionAccess(
				subscription,
				{
					productIdsByPlanId: deps.config.productIdsByPlanId,
				},
			),
		}))
		.find(
			({ subscription, access }) =>
				access !== null &&
				isChangeableSubscriptionStatus(subscription.status),
		);
	if (!current) {
		throw new BillingApplicationError("subscription_not_active");
	}
	if (current.subscription.productId === productId) {
		throw new BillingApplicationError("subscription_plan_unchanged");
	}
	// Annual subscriptions cannot move back to monthly billing; the shorter
	// interval only becomes available again after the subscription ends.
	if (
		isAnnualToMonthlyDowngrade(
			current.access?.billingInterval,
			input.billingInterval,
		)
	) {
		throw new BillingApplicationError(
			"billing_interval_downgrade_not_allowed",
		);
	}

	const updatedSubscription = await deps.provider.updateSubscriptionProduct({
		organizationId,
		polarSubscriptionId: current.subscription.polarSubscriptionId,
		productId,
	});
	// Persist the change right away so the caller sees the new plan without
	// waiting for the subscription webhook, which stays as an idempotent backup.
	await deps.subscriptionStore.upsertPolarSubscription(updatedSubscription);
	try {
		await deps.config.onSubscriptionUpsert?.(
			updatedSubscription.organizationId,
		);
	} catch (error) {
		// Polar and the local subscription record are already updated. The
		// webhook remains responsible for retrying this policy refresh.
		logServerError("billing subscription policy refresh", error);
	}

	return {
		...(await readOrganizationBillingStatus(deps, organizationId)),
		canManageBilling: true,
	};
}
