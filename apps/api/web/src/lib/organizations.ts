export type Role = "owner" | "admin" | "member";
export type AccessStatus = "active" | "pending_key" | "revoked";
export type InvitationStatus =
  "pending" | "expired" | "canceled" | "rejected" | "accepted";
export interface OrganizationSummary {
  id: string;
  name: string;
  role: Role;
  sharing?: { enabled: boolean };
  billingUrl?: string | null;
}
export interface Member {
  id: string;
  name: string;
  email: string;
  role: Role;
}
export interface Invitation {
  id: string;
  email: string;
  status: InvitationStatus;
  expiresAt: string;
}
export interface OrganizationVault {
  id: string;
  name: string;
  shared: boolean;
  status?: AccessStatus;
  members: { userId: string; email: string; status: AccessStatus }[];
}
export interface Organization extends OrganizationSummary {
  sharing: { enabled: boolean };
  billingUrl?: string | null;
  members: Member[];
  invitations: Invitation[];
  vaults: OrganizationVault[];
}
export function canManage(
  organization: { role: Role } | null | undefined,
): boolean {
  return organization?.role === "owner" || organization?.role === "admin";
}
export function organizationPath(id: string, suffix = ""): string {
  return `/v1/organizations/${encodeURIComponent(id)}${suffix}`;
}

export function organizationVaultsPath(id: string) {
  return `/o/${encodeURIComponent(id)}/vaults`;
}

export function localizedBillingUrl(billingUrl: string, locale: string) {
  const url = new URL(billingUrl);
  if (locale !== "en") url.pathname = `/${locale}/billing`;
  return url.toString();
}

export function safeLocalizedBillingUrl(
  billingUrl: string | null | undefined,
  locale: string,
): string | null {
  if (!billingUrl) return null;
  try {
    return localizedBillingUrl(billingUrl, locale);
  } catch {
    return null;
  }
}

// Memberships arrive oldest first, matching the API's default for vault creation.
export function preferredOrganization(
  organizations: OrganizationSummary[],
  userId: string,
  requested?: string | null,
) {
  const remembered = rememberedOrganization(userId);
  return (
    organizations.find((item) => item.id === requested) ??
    organizations.find((item) => item.id === remembered) ??
    organizations[0]
  );
}

function rememberedOrganization(userId: string) {
  try {
    return localStorage.getItem(`synch.organization.${userId}`);
  } catch {
    return null;
  }
}

export function rememberOrganization(userId: string, organizationId: string) {
  try {
    localStorage.setItem(`synch.organization.${userId}`, organizationId);
  } catch {
    // The route still carries the selection when browser storage is unavailable.
  }
}
