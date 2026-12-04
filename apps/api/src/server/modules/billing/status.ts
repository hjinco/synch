import type { SubscriptionPlanId } from "../subscription";
import { isBillingManagerRole } from "./policy";
import type { BillingStatus } from "./billing";
import type { BillingDependencies } from "./billing-service";
import { readMembership } from "./membership";

type OrganizationBillingStatus = Omit<BillingStatus, "canManageBilling">;

export async function readOrganizationBillingStatus(deps: BillingDependencies,
	organizationId: string,
): Promise<OrganizationBillingStatus> {
	const subscriptions =
		await deps.subscriptionStore.readOrganizationSubscriptionStatuses(
			organizationId,
		);
	const activeSubscription = subscriptions
		.map((subscription) => ({
			subscription,
			access: deps.subscriptionAccessReader.readSubscriptionAccess(
				subscription,
				{
					productIdsByPlanId: deps.config.productIdsByPlanId,
				},
			),
		}))
		.find(({ access }) => access !== null);
	const active = activeSubscription !== undefined;
	const planId: SubscriptionPlanId =
		activeSubscription?.access?.planId ?? "free";
	return {
		planId,
		billingInterval: activeSubscription?.access?.billingInterval ?? null,
		active,
		status:
			activeSubscription?.subscription.status ??
			subscriptions[0]?.status ??
			"none",
		cancelAtPeriodEnd:
			activeSubscription?.subscription.cancelAtPeriodEnd ??
			subscriptions[0]?.cancelAtPeriodEnd ??
			false,
		periodEnd:
			(
				activeSubscription?.subscription.periodEnd ??
				subscriptions[0]?.periodEnd
			)?.toISOString() ?? null,
	};
}

export async function readBillingStatus(deps: BillingDependencies,
	userId: string,
	selectedOrganizationId?: string,
): Promise<BillingStatus> {
	const { organizationId, role } = await readMembership(deps, userId, selectedOrganizationId);
	return {
		...(await readOrganizationBillingStatus(deps, organizationId)),
		canManageBilling: isBillingManagerRole(role),
		...(deps.config.productIdsByPlanId?.plus
			? {
					availablePlusIntervals: (["monthly", "annual"] as const).filter(
						(interval) => deps.config.productIdsByPlanId?.plus?.[interval],
					),
				}
			: {}),
	};
}
