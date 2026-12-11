export type MaintenanceJobKey = "blob_gc" | "health_summary_flush";

const BLOB_GC_ALARM_BUCKET_MS = 30 * 60 * 1000;
const MAINTENANCE_RETRY_MIN_MS = 30 * 1000;
const MAINTENANCE_RETRY_MAX_MS = 15 * 60 * 1000;

export function maintenanceJobDueAt(key: MaintenanceJobKey, dueAt: number): number {
	if (key !== "blob_gc") {
		return dueAt;
	}
	return Math.ceil(dueAt / BLOB_GC_ALARM_BUCKET_MS) * BLOB_GC_ALARM_BUCKET_MS;
}

export function maintenanceRetryDelayMs(retryCount: number): number {
	return Math.min(
		MAINTENANCE_RETRY_MAX_MS,
		MAINTENANCE_RETRY_MIN_MS * 2 ** Math.max(0, retryCount - 1),
	);
}
