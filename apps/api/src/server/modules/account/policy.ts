import type { DeletionOrganization, Subscription } from "./types";

export const RECENT_LOGIN_MS = 10 * 60 * 1000;

export function isRecentLogin(signedInAt: number, now: number): boolean {
  return signedInAt > now - RECENT_LOGIN_MS && signedInAt <= now;
}

// Plan entitlements alone do not settle billing. An unrecognized product or a
// subscription waiting for another payment attempt must not become "free".
export function subscriptionBlocksDeletion(subscription: Subscription, now: number): boolean {
  if (subscription.status === "incomplete_expired") return false;
  if (subscription.status !== "canceled" && subscription.status !== "unpaid") return true;
  return !subscription.periodEnd || !(subscription.periodEnd.getTime() <= now);
}

export function organizationBlocksDeletion(org: DeletionOrganization): boolean {
  return (
    org.vaultCount > 0 ||
    org.deletingVaultCount > 0 ||
    org.otherMemberCount > 0 ||
    org.subscription !== null
  );
}
