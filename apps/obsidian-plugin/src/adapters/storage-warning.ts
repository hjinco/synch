export interface StorageWarningStatus {
  storageUsedBytes: number;
  storageLimitBytes: number;
}

export const STORAGE_APPROACHING_RATIO = 0.8;
export const STORAGE_WARNING_RATIO = 0.95;

export function getStorageDisplayState(
  status: StorageWarningStatus | null,
  needsMoreStorage = false,
): "normal" | "approaching_limit" | "near_limit" | "needs_more_storage" {
  if (
    needsMoreStorage ||
    (status !== null && isStorageFullStatus(status))
  ) {
    return "needs_more_storage";
  }

  if (isStorageWarningStatus(status)) {
    return "near_limit";
  }

  return isStorageApproachingStatus(status) ? "approaching_limit" : "normal";
}

export function getStorageUsageRatio(status: StorageWarningStatus): number | null {
  if (status.storageLimitBytes <= 0) {
    return null;
  }

  return status.storageUsedBytes / status.storageLimitBytes;
}

export function isStorageApproachingStatus(
  status: StorageWarningStatus | null,
): boolean {
  if (!status) {
    return false;
  }

  const ratio = getStorageUsageRatio(status);
  return ratio !== null && ratio >= STORAGE_APPROACHING_RATIO;
}

export function isStorageWarningStatus(
  status: StorageWarningStatus | null,
): boolean {
  if (!status) {
    return false;
  }

  const ratio = getStorageUsageRatio(status);
  return ratio !== null && ratio >= STORAGE_WARNING_RATIO;
}

export function isStorageFullStatus(status: StorageWarningStatus): boolean {
  const ratio = getStorageUsageRatio(status);
  return ratio !== null && ratio >= 1;
}
