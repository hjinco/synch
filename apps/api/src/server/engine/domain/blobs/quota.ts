import type { StorageStatusSnapshot } from "../vault-health/state";

export type QuotaRejection = {
  kind: "rejected";
  code: "quota_exceeded";
  storageLimitBytes: number;
  usedBytes: number;
  sizeBytes: number;
};

/** Check a new physical reservation against the vault. Callers exclude
 * existing reservations and never rely on the size of the logical file. */
export function checkStorageQuota(
  { storageUsedBytes, storageLimitBytes }: StorageStatusSnapshot,
  newBytes: number,
): QuotaRejection | null {
  if (storageLimitBytes <= 0 || newBytes <= storageLimitBytes - storageUsedBytes) return null;
  return {
    kind: "rejected",
    code: "quota_exceeded",
    storageLimitBytes,
    usedBytes: storageUsedBytes,
    sizeBytes: newBytes,
  };
}
