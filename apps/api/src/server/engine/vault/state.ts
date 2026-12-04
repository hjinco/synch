export type VaultPolicySnapshot = {
	storageLimitBytes: number;
	maxFileSizeBytes: number;
};

export type StorageStatusSnapshot = {
	storageUsedBytes: number;
	storageLimitBytes: number;
};

export type VaultStateLimits = VaultPolicySnapshot & {
	versionHistoryRetentionDays: number;
};

export function publicLimits({
	storageLimitBytes,
	maxFileSizeBytes,
}: VaultStateLimits): VaultPolicySnapshot {
	return { storageLimitBytes, maxFileSizeBytes };
}

export type SyncPauseState = { pausedAt: number; reason: string };
