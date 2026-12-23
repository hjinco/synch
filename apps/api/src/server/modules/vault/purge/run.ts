import type { RetentionEmailQueue } from "../retention/queue";
import { PURGE_LEASE_MS, type PurgeJob, type createPurgeJobStore } from "../storage/purge-jobs";

const MAX_JOBS_PER_RUN = 20;

export class VaultPurgeService {
  constructor(
    private readonly store: ReturnType<typeof createPurgeJobStore>,
    private readonly coordinator: { purgeVault(vaultId: string): Promise<void> },
    private readonly notices?: RetentionEmailQueue,
  ) {}

  async run(): Promise<void> {
    for (let i = 0; i < MAX_JOBS_PER_RUN; i++) {
      const now = Date.now();
      const job = await this.store.claim(now, now + PURGE_LEASE_MS);
      if (!job) return;
      await this.attempt(job);
    }
  }

  async attempt(job: PurgeJob): Promise<"running" | "deleted" | "failed"> {
    try {
      let deletedAt = job.purgedAt;
      if (deletedAt === null) {
        await this.coordinator.purgeVault(job.vaultId);
        deletedAt = Date.now();
        if (!(await this.store.finishPurge(job, deletedAt))) return "running";
      }
      if (job.notice) {
        if (!this.notices) throw new Error("Retention notification queue unavailable");
        await this.notices.enqueueDeletionNotice({
          vaultId: job.vaultId,
          notice: job.notice,
          deletedAt,
        });
      }
      await this.store.complete(job);
      return "deleted";
    } catch (error) {
      const delay = 60_000 * 2 ** Math.min(job.attempt - 1, 6);
      await this.store.retry(
        job,
        Date.now() + delay,
        error instanceof Error ? error.message : String(error),
      );
      console.error("Vault purge job failed", { vaultId: job.vaultId, attempt: job.attempt });
      return "failed";
    }
  }
}
