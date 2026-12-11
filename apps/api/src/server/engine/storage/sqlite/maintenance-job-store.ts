import type { MaintenanceJobKey, MaintenanceJobStore } from "../../maintenance/scheduler";
import type { CoordinatorStorageHandle } from "./storage-handle";

const BLOB_GC_ALARM_BUCKET_MS = 30 * 60 * 1000;

export class SqliteMaintenanceJobStore implements MaintenanceJobStore {
	constructor(private readonly sql: Pick<CoordinatorStorageHandle, "exec">) {}

	enqueueEarlier(key: MaintenanceJobKey, dueAt: number, now: number): boolean {
		const scheduledDueAt = maintenanceJobDueAt(key, dueAt);
		const existing = this.sql.exec<{ due_at: number }>(
			"SELECT due_at FROM maintenance_jobs WHERE key = ?", key,
		).toArray()[0];
		if (existing && Number(existing.due_at) <= scheduledDueAt) {
			return false;
		}

		this.sql.exec(
			`
			INSERT INTO maintenance_jobs (key, due_at, retry_count, updated_at)
			VALUES (?, ?, 0, ?)
			ON CONFLICT(key) DO UPDATE SET
				due_at = min(maintenance_jobs.due_at, excluded.due_at),
				updated_at = excluded.updated_at
			`,
			key,
			scheduledDueAt,
			now,
		);
		return true;
	}
}

export function maintenanceJobDueAt(key: MaintenanceJobKey, dueAt: number): number {
	if (key !== "blob_gc") {
		return dueAt;
	}
	return Math.ceil(dueAt / BLOB_GC_ALARM_BUCKET_MS) * BLOB_GC_ALARM_BUCKET_MS;
}
