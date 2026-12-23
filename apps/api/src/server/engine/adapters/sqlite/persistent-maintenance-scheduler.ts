import { systemRuntime } from "../runtime";
import type { EngineRuntime, ReportError } from "../../application/ports/runtime";
import type { MaintenanceJobKey } from "../../domain/vault-health/deadlines";
import { formatLogError } from "../../../platform/logging";
import type {
  MaintenanceJobHandlers,
  MaintenanceRunner,
  MaintenanceScheduler,
} from "../../application/ports/maintenance";

import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";
import { SqliteMaintenanceJobStore } from "./maintenance-job-store";
import type { CoordinatorStorageHandle } from "./storage-handle";

const MAX_DRAINED_JOBS_PER_ALARM = 16;
/** The runtime owns waking the coordinator; the scheduler owns durable jobs. */
export interface MaintenanceAlarm {
  getAlarm(): number | null | Promise<number | null>;
  setAlarm(at: number): void | Promise<void>;
  deleteAlarm(): void | Promise<void>;
}

type MaintenanceJob = {
  key: MaintenanceJobKey;
  dueAt: number;
  retryCount: number;
};

export class PersistentMaintenanceScheduler implements MaintenanceScheduler, MaintenanceRunner {
  private readonly jobs: SqliteMaintenanceJobStore;

  constructor(
    private readonly sql: Pick<CoordinatorStorageHandle, "exec">,
    private readonly alarm: MaintenanceAlarm,
    private readonly logSource: string,
    private readonly runtime: Pick<EngineRuntime, "now" | "reportError"> = systemRuntime,
  ) {
    this.jobs = new SqliteMaintenanceJobStore(sql);
  }

  async defer(key: MaintenanceJobKey, dueAt: number, now = this.runtime.now()): Promise<void> {
    if (!this.jobs.enqueueEarlier(key, dueAt, now)) return;
    await this.rearm();
  }

  async drain(handlers: MaintenanceJobHandlers, readTime = this.runtime.now): Promise<void> {
    for (let i = 0; i < MAX_DRAINED_JOBS_PER_ALARM; i += 1) {
      // I/O in the previous job may have made more work due, including
      // a health flush enqueued by that job.
      const now = readTime();
      const job = this.readNextDueJob(now);
      if (!job) {
        break;
      }

      try {
        const handler = handlers[job.key];
        if (!handler) throw new Error(`No maintenance handler for ${job.key}`);
        const deadline = await handler(now);
        const nextDueAt = typeof deadline === "function" ? deadline() : deadline;
        if (nextDueAt === null) {
          this.deleteJob(job.key);
        } else {
          this.rescheduleJob(job.key, nextDueAt, now);
        }
      } catch (error) {
        const failedAt = readTime();
        const failedJob = this.rescheduleFailedJob(job, error, failedAt);
        logMaintenanceJobError(
          this.runtime.reportError,
          this.logSource,
          job,
          failedJob,
          error,
          failedAt,
        );
      }
    }

    await this.rearm();
  }

  rearm(): Promise<void> {
    return this.updateAlarm("replace");
  }

  ensureArmed(): Promise<void> {
    return this.updateAlarm("earlier");
  }

  private async updateAlarm(mode: "replace" | "earlier") {
    // Read the durable deadline after the await. Another request may
    // have enqueued earlier work while the runtime looked up the alarm.
    const existing = await this.alarm.getAlarm();
    const next = this.readNextDueAt();
    if (existing === next) return;
    if (next === null) {
      if (mode === "replace") await this.alarm.deleteAlarm();
    } else if (mode === "replace" || existing === null || next < existing) {
      await this.alarm.setAlarm(next);
    }
  }

  private readNextDueJob(now: number): MaintenanceJob | null {
    const row = this.sql
      .exec<{
        key: string;
        due_at: number;
        retry_count: number;
      }>(
        `
				SELECT key, due_at, retry_count
				FROM maintenance_jobs
				WHERE due_at <= ?
				ORDER BY due_at ASC, key ASC
				LIMIT 1
				`,
        now,
      )
      .toArray()[0];
    if (!row || !isMaintenanceJobKey(row.key)) {
      return null;
    }

    return {
      key: row.key,
      dueAt: Number(row.due_at),
      retryCount: Number(row.retry_count),
    };
  }

  private readNextDueAt(): number | null {
    const row = this.sql
      .exec<{ due_at: number }>(
        `
				SELECT due_at
				FROM maintenance_jobs
				ORDER BY due_at ASC
				LIMIT 1
				`,
      )
      .toArray()[0];
    return row ? Number(row.due_at) : null;
  }

  private deleteJob(key: MaintenanceJobKey): void {
    this.sql.exec("DELETE FROM maintenance_jobs WHERE key = ?", key);
  }

  private rescheduleJob(key: MaintenanceJobKey, dueAt: number, now: number): void {
    this.sql.exec(
      `
			INSERT INTO maintenance_jobs (key, due_at, retry_count, updated_at)
			VALUES (?, ?, 0, ?)
			ON CONFLICT(key) DO UPDATE SET
				due_at = excluded.due_at,
				retry_count = 0,
				last_error = NULL,
				last_error_at = NULL,
				updated_at = excluded.updated_at
			`,
      key,
      dueAt,
      now,
    );
  }

  private rescheduleFailedJob(
    job: MaintenanceJob,
    error: unknown,
    now: number,
  ): { nextDueAt: number; retryCount: number } {
    const retryCount = job.retryCount + 1;
    const nextDueAt = now + maintenanceRetryDelayMs(retryCount);
    this.sql.exec(
      `
			UPDATE maintenance_jobs
			SET due_at = ?,
				retry_count = ?,
				last_error = ?,
				last_error_at = ?,
				updated_at = ?
			WHERE key = ?
			`,
      nextDueAt,
      retryCount,
      formatCompactError(error),
      now,
      now,
      job.key,
    );
    return { nextDueAt, retryCount };
  }
}

function isMaintenanceJobKey(value: string): value is MaintenanceJobKey {
  return (
    value === "socket_expiry" ||
    value === "blob_gc" ||
    value === "blob_io" ||
    value === "health_summary_flush"
  );
}

function formatCompactError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

function logMaintenanceJobError(
  reportError: ReportError,
  source: string,
  job: MaintenanceJob,
  failedJob: { nextDueAt: number; retryCount: number },
  error: unknown,
  now: number,
): void {
  reportError(`${source} maintenance job failed`, {
    jobKey: job.key,
    dueAt: job.dueAt,
    failedAt: now,
    retryCount: failedJob.retryCount,
    nextDueAt: failedJob.nextDueAt,
    error: formatLogError(error),
  });
}
