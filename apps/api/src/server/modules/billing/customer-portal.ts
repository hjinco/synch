import type { BillingProvider } from "./provider";
import type { BillingApplicationConfig, CustomerPortalResult } from "./types";
import type { BillingAccountStore } from "./storage/contracts";
import { BillingApplicationError } from "./errors";
import { requireBillingManager } from "./membership";
import { resolveBillingPortalReturnUrl } from "./return-path";

type PortalDependencies = {
  accountStore: BillingAccountStore;
  provider: Pick<BillingProvider, "createCustomerPortalSession">;
  config: Pick<BillingApplicationConfig, "wwwBaseUrl">;
};

export async function createCustomerPortalSession(
  deps: PortalDependencies,
  userId: string,
  returnPath = "/billing",
  selectedOrganizationId?: string,
): Promise<CustomerPortalResult> {
  const returnUrl = resolveBillingPortalReturnUrl(returnPath, deps.config.wwwBaseUrl);
  if (!returnUrl) {
    throw new BillingApplicationError("invalid_billing_portal_return_path");
  }

  const organizationId = await requireBillingManager(deps, userId, selectedOrganizationId);
  const polarCustomerId = await deps.accountStore.readOrganizationPolarCustomerId(organizationId);
  if (!polarCustomerId) {
    throw new BillingApplicationError("billing_customer_not_found");
  }

  return await deps.provider.createCustomerPortalSession({
    polarCustomerId,
    returnUrl,
  });
}
