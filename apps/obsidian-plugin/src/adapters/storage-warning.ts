import type { SyncStorageStatus } from "@synch/sync-runtime";

export type StorageDisplayState = "normal" | "approaching_limit" | "near_limit" | "needs_more_storage";

export function getStorageDisplayState(
  status: SyncStorageStatus | null,
  needsMoreStorage = false,
): StorageDisplayState {
  if (needsMoreStorage) return "needs_more_storage";
  if (!status || status.storageLimitBytes <= 0) return "normal";

  const ratio = status.storageUsedBytes / status.storageLimitBytes;
  if (ratio >= 1) return "needs_more_storage";
  if (ratio >= 0.95) return "near_limit";
  return ratio >= 0.8 ? "approaching_limit" : "normal";
}
