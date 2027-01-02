export type Role = "owner" | "admin" | "member";
export type AccessStatus = "active" | "pending_key" | "revoked";
export type InvitationStatus =
  "pending" | "expired" | "canceled" | "rejected" | "accepted";
export interface OrganizationPlan {
  id: string;
  name: string;
  limits: {
    syncedVaults: number;
    storageLimitBytes: number;
    versionHistoryRetentionDays?: number;
  };
}
export interface OrganizationSummary {
  id: string;
  name: string;
  role: Role;
  sharing?: { enabled: boolean };
  billingUrl?: string | null;
  plan?: OrganizationPlan;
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

const BILLING_WEB_LOCALES = new Set(["ko", "ja", "zh-cn", "zh-tw", "de"]);

export function localizedBillingUrl(billingUrl: string, locale: string) {
  const url = new URL(billingUrl);
  if (BILLING_WEB_LOCALES.has(locale)) url.pathname = `/${locale}/billing`;
  return url.toString();
}

export function isSelfHosted(organization?: OrganizationSummary | null): boolean {
  return organization?.plan?.id === "self_hosted";
}

export function organizationBillingUrl(
  organization: OrganizationSummary | null | undefined,
  locale: string,
): string | null {
  // Older community servers returned a billing URL even without billing support.
  if (!organization?.billingUrl || isSelfHosted(organization)) return null;
  try {
    return localizedBillingUrl(organization.billingUrl, locale);
  } catch {
    return null;
  }
}

export function isUpgradeablePlan(plan?: { id: string } | null): boolean {
  return plan?.id === "free" || plan?.id === "starter";
}

export function formatBytes(bytes: number): string {
  const safeBytes = Math.max(0, bytes);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = safeBytes;
  let unitIndex = 0;
  while (value >= 1000 && unitIndex < units.length - 1) {
    value /= 1000;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${Math.round(safeBytes)} B`;
  }
  const rounded = Math.round(value * 10) / 10;
  return `${rounded.toLocaleString("en-US")} ${units[unitIndex]}`;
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
