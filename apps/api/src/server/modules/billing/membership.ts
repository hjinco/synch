import type { BillingAccountStore } from "./storage/contracts";
import { isBillingManagerRole } from "./policy";
import { BillingApplicationError } from "./errors";

export type MembershipDependencies = {
  accountStore: Pick<
    BillingAccountStore,
    "readDefaultOrganizationIdForUser" | "readOrganizationRoleForUser"
  >;
};

export async function readMembership(
  deps: MembershipDependencies,
  userId: string,
  selectedOrganizationId?: string,
) {
  const organizationId =
    selectedOrganizationId ?? (await deps.accountStore.readDefaultOrganizationIdForUser(userId));
  if (!organizationId) throw new BillingApplicationError("organization_required");
  const role = await deps.accountStore.readOrganizationRoleForUser(userId, organizationId);
  if (!role) throw new BillingApplicationError("billing_permission_required");
  return { organizationId, role };
}

export async function requireBillingManager(
  deps: MembershipDependencies,
  userId: string,
  selectedOrganizationId?: string,
) {
  const { organizationId, role } = await readMembership(deps, userId, selectedOrganizationId);
  if (!isBillingManagerRole(role)) throw new BillingApplicationError("billing_permission_required");
  return organizationId;
}
