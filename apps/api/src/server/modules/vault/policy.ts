export type VaultAuthorizationFacts = {
  vault: {
    organizationId: string;
    deleted: boolean;
  } | null;
  vaultMembership: {
    status: string;
  } | null;
  organizationRole: string | null;
};

export function canAccessVault(facts: VaultAuthorizationFacts): boolean {
  return (
    facts.vault !== null &&
    !facts.vault.deleted &&
    facts.vaultMembership?.status === "active" &&
    facts.organizationRole !== null
  );
}

export function canRequestVaultDeletion(facts: VaultAuthorizationFacts): boolean {
  return (
    facts.vault !== null &&
    (facts.organizationRole === "owner" || facts.organizationRole === "admin")
  );
}

/** Organization membership grants eligibility; only key enrollment enables sync. */
export function vaultEnrollmentStatus(membership: { status: string } | null | undefined): string {
  return !membership || membership.status === "revoked" ? "pending_key" : membership.status;
}

/** Free remote vaults are deleted after 90 days without a synced change. */
export const FREE_VAULT_INACTIVITY_DELETE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

export const FREE_VAULT_INACTIVITY_DELETE_DAYS = Math.round(
  FREE_VAULT_INACTIVITY_DELETE_AFTER_MS / (24 * 60 * 60 * 1000),
);

/**
 * Only free-plan organizations are subject to inactivity-based vault
 * deletion. Kept as a string predicate so the vault domain does not need to
 * depend on the subscription domain.
 */
export function isInactivityDeletionPlan(planId: string): boolean {
  return planId === "free";
}
