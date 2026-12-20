export type VaultPolicySnapshot = {
  storageLimitBytes: number;
};

export type StorageStatusSnapshot = {
  storageUsedBytes: number;
  storageLimitBytes: number;
};

export type VaultStateLimits = VaultPolicySnapshot & {
  versionHistoryRetentionDays: number;
};

export function publicLimits({ storageLimitBytes }: VaultStateLimits): VaultPolicySnapshot {
  return { storageLimitBytes };
}

export type SyncPauseState = { pausedAt: number; reason: string };

export function equalLimits(a: VaultStateLimits, b: VaultStateLimits) {
  return (
    a.storageLimitBytes === b.storageLimitBytes &&
    a.versionHistoryRetentionDays === b.versionHistoryRetentionDays
  );
}
