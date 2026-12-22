/** The API has already verified the token's signature, expiry and vault scope. */
export type VerifiedVaultAccess = {
  vaultId: string;
  userId: string;
  accessVersion: number;
};
export type VaultAccessDecision =
  | { ok: true }
  | { ok: false; status: 403 | 503; code: string; message: string };
export type SyncAccessSnapshot = {
  deleted?: boolean;
  suspended: boolean;
  grants: { userId: string; accessVersion: number }[];
};

/** Keys distinguish vault-wide suspension from individual user revocations. */
export type SyncAccessRevocation = {
  key: string;
  /** Null for a vault-wide suspension. */
  minimumVersion: number | null;
  expiresAt: number;
};

export const deletionKey = "deleted";
const suspensionKey = "vault";
const userKey = (id: string) => `user:${id}`;

export function sharingDenial(
  records: ReadonlyMap<string, SyncAccessRevocation>,
  userId: string,
  version: number,
  now: number,
) {
  const deletion = records.get(deletionKey);
  if (deletion && deletion.expiresAt > now) {
    return {
      code: "vault_access_denied",
      error: "vault_access_denied",
      message: "This vault has been deleted",
    } as const;
  }
  const suspension = records.get(suspensionKey);
  if (suspension && suspension.expiresAt > now) {
    return {
      code: "sharing_suspended",
      error: "sharing_suspended",
      message: "Shared vault sync is paused until the organization renews Sync Plus",
    } as const;
  }
  const user = records.get(userKey(userId));
  if (
    user &&
    user.expiresAt > now &&
    user.minimumVersion !== null &&
    version < user.minimumVersion
  ) {
    return {
      code: "vault_access_denied",
      error: "vault_access_denied",
      message: "This sync session is no longer authorized",
    } as const;
  }
  return null;
}

export function reconcileSharing(
  current: ReadonlyMap<string, SyncAccessRevocation>,
  snapshot: SyncAccessSnapshot,
  expiresAt: number,
) {
  const writes = new Map<string, SyncAccessRevocation>();
  for (const grant of snapshot.grants) {
    if (grant.accessVersion <= 1) continue;
    const key = userKey(grant.userId);
    const previous = writes.get(key) ?? current.get(key);
    writes.set(key, {
      key,
      minimumVersion: Math.max(grant.accessVersion, previous?.minimumVersion ?? 0),
      expiresAt: Math.max(expiresAt, previous?.expiresAt ?? 0),
    });
  }
  if (snapshot.deleted)
    writes.set(deletionKey, { key: deletionKey, minimumVersion: null, expiresAt });
  if (snapshot.suspended)
    writes.set(suspensionKey, { key: suspensionKey, minimumVersion: null, expiresAt });
  return { writes: [...writes.values()], remove: snapshot.suspended ? null : suspensionKey };
}
