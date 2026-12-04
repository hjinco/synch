export type VaultPolicySnapshot = {
	storageLimitBytes: number;
	maxFileSizeBytes: number;
};

export type StorageStatusSnapshot = {
	storageUsedBytes: number;
	storageLimitBytes: number;
};

export type VaultStateLimits = {
	storageLimitBytes: number;
	maxFileSizeBytes: number;
	versionHistoryRetentionDays: number;
};

export function publicLimits({ storageLimitBytes, maxFileSizeBytes }: VaultStateLimits): VaultPolicySnapshot {
	return { storageLimitBytes, maxFileSizeBytes };
}
