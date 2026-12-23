import { afterEach, describe, expect, it, vi } from "vitest";

import { HealthService } from "./health-service";
import { CoordinatorMaintenanceScheduler } from "../../../../deploy/runtimes/cloudflare/maintenance-scheduler";
import { runMaintenance } from "./jobs";
import { ACTIVE_WITHOUT_RECENT_COMMIT_MS } from "../../domain/vault-health/health-policy";
import type { HealthStateStore, VaultHealthSnapshot } from "../ports/health-store";
import {
  createTestDurableObjectState,
  type TestJob,
} from "../../../../../test/helpers/maintenance-state";

const noSockets = { listSocketSessions: () => [] };

describe("maintenance health flush drain", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("persists the next health deadline via drain when defer cannot move an overdue job", async () => {
    const lastCommitAt = 1_000;
    const now = 61_000;
    const nextDueAt = lastCommitAt + ACTIVE_WITHOUT_RECENT_COMMIT_MS;
    const job: TestJob = {
      key: "health_summary_flush",
      dueAt: now - 1,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: now - 1,
    };
    const ctx = createTestDurableObjectState(job, job.dueAt);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);
    const healthService = new HealthService(
      () => now,
      createStateRepository({
        readHealthSnapshot: vi.fn(() => createSnapshot({ lastCommitAt })),
      }),
      { upsert: vi.fn(async () => {}) },
      30 * 24 * 60 * 60 * 1000,
      scheduler,
    );

    await runMaintenance(
      scheduler,
      { runScheduledGc: async () => () => null },
      healthService,
      noSockets,
      () => now,
      async () => null,
    );

    // Overdue job makes defer a no-op; the returned nextDueAt must reschedule.
    expect(job).toMatchObject({
      key: "health_summary_flush",
      dueAt: nextDueAt,
      retryCount: 0,
    });
    expect(ctx.storage.setAlarm).toHaveBeenCalledWith(nextDueAt);
  });

  it("deletes the health flush job when no future deadline remains", async () => {
    const lastCommitAt = 1_000;
    const now = lastCommitAt + ACTIVE_WITHOUT_RECENT_COMMIT_MS;
    const job: TestJob = {
      key: "health_summary_flush",
      dueAt: now - 1,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: now - 1,
    };
    const ctx = createTestDurableObjectState(job, job.dueAt);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);
    const healthService = new HealthService(
      () => now,
      createStateRepository({
        readHealthSnapshot: vi.fn(() => createSnapshot({ lastCommitAt })),
      }),
      { upsert: vi.fn(async () => {}) },
      30 * 24 * 60 * 60 * 1000,
      scheduler,
    );

    await runMaintenance(
      scheduler,
      { runScheduledGc: async () => () => null },
      healthService,
      noSockets,
      () => now,
      async () => null,
    );

    expect(job.dueAt).toBe(0);
    expect(ctx.storage.deleteAlarm).toHaveBeenCalled();
  });
});

function createSnapshot(overrides: Partial<VaultHealthSnapshot> = {}): VaultHealthSnapshot {
  return {
    vaultId: "vault-1",
    currentCursor: 1,
    entryCount: 1,
    liveBlobCount: 1,
    stagedBlobCount: 0,
    pendingDeleteBlobCount: 0,
    collectiblePendingDeleteBlobCount: 0,
    storageUsedBytes: 10,
    storageLimitBytes: 100,
    activeLocalVaultCount: 1,
    websocketCount: 1,
    oldestStagedBlobAgeMs: null,
    oldestPendingDeleteAgeMs: null,
    lastCommitAt: 1_000,
    lastGcAt: null,
    ...overrides,
  };
}

function createStateRepository(overrides: Partial<HealthStateStore> = {}): HealthStateStore {
  return {
    readHealthSnapshot: vi.fn(() => null),
    readStorageStatus: vi.fn(() => ({
      storageUsedBytes: 0,
      storageLimitBytes: 100,
    })),
    ...overrides,
  };
}
