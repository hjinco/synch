import type {
  HealthStateStore,
  VaultSyncStatusSummary,
  VaultSyncStatusWriter,
} from "../ports/health-store";
import type { MaintenanceScheduler } from "../ports/maintenance";
import {
  DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS,
  evaluateHealth,
  nextHealthSummaryFlushAt,
} from "../../domain/vault-health/health-policy";

export class HealthService {
  private scheduledFlushAt: number | null = null;
  constructor(
    private readonly now: () => number,
    private readonly healthStore: HealthStateStore,
    private readonly syncStatusRepository: VaultSyncStatusWriter | null,
    private readonly cursorActiveTtlMs: number,
    private readonly maintenanceScheduler: MaintenanceScheduler,
  ) {}

  async scheduleSummaryFlush(now = this.now()): Promise<void> {
    const flushAt = now + DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS;
    if (this.scheduledFlushAt !== null && this.scheduledFlushAt <= flushAt) {
      return;
    }

    await this.maintenanceScheduler.defer("health_summary_flush", flushAt, now);
    this.scheduledFlushAt = flushAt;
  }

  async flushSummary(
    options: { now?: number; throwOnError?: boolean } = {},
  ): Promise<number | null> {
    if (!this.syncStatusRepository) {
      return null;
    }

    const now = options.now ?? this.now();
    const snapshot = this.healthStore.readHealthSnapshot(now, this.cursorActiveTtlMs);
    if (!snapshot) {
      return null;
    }

    const evaluated = evaluateHealth(snapshot, now);
    const summary: VaultSyncStatusSummary = {
      ...snapshot,
      healthStatus: evaluated.status,
      healthReasons: evaluated.reasons,
    };

    try {
      await this.syncStatusRepository.upsert(summary, now);
      const nextDueAt = nextHealthSummaryFlushAt(summary, now);
      this.scheduledFlushAt = nextDueAt;
      if (nextDueAt !== null) {
        await this.maintenanceScheduler.defer("health_summary_flush", nextDueAt, now);
      }
      return nextDueAt;
    } catch (error) {
      this.scheduledFlushAt = null;
      if (options.throwOnError) {
        throw error;
      }
      await this.maintenanceScheduler.defer("health_summary_flush", now, now);
      return null;
    }
  }
}
