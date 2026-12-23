import { initialJobDeadline } from "../../application/maintenance/jobs";
import type { MaintenanceJobKey } from "../../domain/vault-health/deadlines";
import type { MaintenanceJobStore } from "../../application/ports/maintenance";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class SqliteMaintenanceJobStore implements MaintenanceJobStore {
  summaryRequestedAt: number | null = null;

  constructor(private readonly sql: Pick<CoordinatorStorageHandle, "exec">) {}

  enqueueEarlier(key: MaintenanceJobKey, dueAt: number, now: number): boolean {
    const scheduledDueAt = initialJobDeadline(key, dueAt, now);
    if (key === "health_summary_flush") {
      this.summaryRequestedAt = Math.min(this.summaryRequestedAt ?? Infinity, scheduledDueAt);
    }
    const existing = this.sql
      .exec<{ due_at: number }>("SELECT due_at FROM maintenance_jobs WHERE key = ?", key)
      .toArray()[0];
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
