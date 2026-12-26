import type { SyncStorageStatus } from "@synch/sync-runtime";

const STORAGE_WARNING_RATIO = 0.95;

export type StorageDisplayState = "normal" | "near_limit" | "needs_more_storage";

export function getStorageDisplayState(
  status: SyncStorageStatus | null,
  needsMoreStorage = false,
): StorageDisplayState {
  if (needsMoreStorage) return "needs_more_storage";
  if (!status || status.storageLimitBytes <= 0) return "normal";

  const ratio = status.storageUsedBytes / status.storageLimitBytes;
  if (ratio >= 1) return "needs_more_storage";
  return ratio >= STORAGE_WARNING_RATIO ? "near_limit" : "normal";
}
