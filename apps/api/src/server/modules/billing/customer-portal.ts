import type { CustomerPortalResult } from "./billing";
import { BillingApplicationError } from "./billing-errors";
import type { BillingDependencies } from "./billing-service";
import { requireBillingManager } from "./membership";

export async function createCustomerPortalSession(deps: BillingDependencies,
	userId: string,
	returnPath = "/billing",
	selectedOrganizationId?: string,
): Promise<CustomerPortalResult> {
	const organizationId = await requireBillingManager(deps, userId, selectedOrganizationId);
	const polarCustomerId =
		await deps.accountStore.readOrganizationPolarCustomerId(organizationId);
	if (!polarCustomerId) {
		throw new BillingApplicationError("billing_customer_not_found");
	}

	return await deps.provider.createCustomerPortalSession({
		polarCustomerId,
		returnUrl: new URL(returnPath, deps.config.wwwBaseUrl).toString(),
	});
}
