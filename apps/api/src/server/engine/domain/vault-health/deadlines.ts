export type MaintenanceJobKey = "blob_gc" | "blob_io" | "health_summary_flush" | "socket_expiry";

const MAINTENANCE_RETRY_MIN_MS = 30 * 1000;
const MAINTENANCE_RETRY_MAX_MS = 15 * 60 * 1000;

export function maintenanceRetryDelayMs(retryCount: number): number {
  return Math.min(
    MAINTENANCE_RETRY_MAX_MS,
    MAINTENANCE_RETRY_MIN_MS * 2 ** Math.max(0, retryCount - 1),
  );
}
