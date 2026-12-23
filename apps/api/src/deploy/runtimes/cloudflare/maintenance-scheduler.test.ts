import { afterEach, describe, expect, it, vi } from "vitest";

import { CoordinatorMaintenanceScheduler } from "./maintenance-scheduler";
import {
  createTestDurableObjectState,
  type TestJob,
} from "../../../../test/helpers/maintenance-state";

describe("CoordinatorMaintenanceScheduler", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the original deadline for a future collection", async () => {
    const job: TestJob = {
      key: "blob_gc",
      dueAt: 0,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: 0,
    };
    const ctx = createTestDurableObjectState(job);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);

    await scheduler.defer("blob_gc", 30 * 60 * 1000 + 1, 1_000);

    expect(job).toMatchObject({
      dueAt: 30 * 60 * 1000 + 1,
      retryCount: 0,
      updatedAt: 1_000,
    });
    expect(ctx.storage.setAlarm).toHaveBeenCalledWith(30 * 60 * 1000 + 1);
  });

  it("does not reset the durable object alarm when it is already scheduled for the next job", async () => {
    const job: TestJob = {
      key: "health_summary_flush",
      dueAt: 10_000,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: 0,
    };
    const ctx = createTestDurableObjectState(job, 10_000);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);

    await scheduler.rearm();

    expect(ctx.storage.getAlarm).toHaveBeenCalled();
    expect(ctx.storage.setAlarm).not.toHaveBeenCalled();
  });

  it.each(["rearm", "ensureArmed"] as const)(
    "uses the latest deadline after an asynchronous alarm read in %s",
    async (method) => {
      const job: TestJob = {
        key: "blob_gc",
        dueAt: 60_000,
        retryCount: 0,
        lastError: null,
        lastErrorAt: null,
        updatedAt: 0,
      };
      const ctx = createTestDurableObjectState(job, 60_000);
      const scheduler = new CoordinatorMaintenanceScheduler(ctx);
      vi.mocked(ctx.storage.getAlarm).mockImplementationOnce(async () => {
        job.dueAt = 35_000;
        return 60_000;
      });
      await scheduler[method]();
      expect(ctx.storage.setAlarm).toHaveBeenCalledExactlyOnceWith(35_000);
    },
  );

  it("skips deferring a job when an existing schedule is already sooner", async () => {
    const job: TestJob = {
      key: "health_summary_flush",
      dueAt: 10_000,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: 500,
    };
    const ctx = createTestDurableObjectState(job, 10_000);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);

    await scheduler.defer("health_summary_flush", 12_000, 1_000);

    expect(job).toMatchObject({
      dueAt: 10_000,
      updatedAt: 500,
    });
    expect(ctx.storage.setAlarm).not.toHaveBeenCalled();
    expect(ctx.storage.getAlarm).not.toHaveBeenCalled();
  });

  it("skips repeated requests for the same GC deadline", async () => {
    const bucket = 60 * 60 * 1000;
    const job: TestJob = {
      key: "blob_gc",
      dueAt: bucket,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: 500,
    };
    const ctx = createTestDurableObjectState(job, bucket);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);

    await scheduler.defer("blob_gc", bucket, 1_000);

    expect(job).toMatchObject({
      dueAt: bucket,
      updatedAt: 500,
    });
    expect(ctx.storage.setAlarm).not.toHaveBeenCalled();
    expect(ctx.storage.getAlarm).not.toHaveBeenCalled();
  });

  it("logs failed maintenance jobs while preserving retry scheduling", async () => {
    const now = 1_000;
    const job: TestJob = {
      key: "blob_gc",
      dueAt: now - 1,
      retryCount: 1,
      lastError: null,
      lastErrorAt: null,
      updatedAt: now - 1,
    };
    const ctx = createTestDurableObjectState(job);
    const error = new Error("d1 unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);
    const handlers = {
      socket_expiry: async () => null,
      blob_io: async () => null,
      blob_gc: vi.fn(async () => {
        throw error;
      }),
      health_summary_flush: vi.fn(async () => null),
    };

    await scheduler.drain(handlers, () => now);

    expect(job).toMatchObject({
      dueAt: 61_000,
      retryCount: 2,
      lastError: "d1 unavailable",
      lastErrorAt: now,
      updatedAt: now,
    });
    expect(ctx.storage.setAlarm).toHaveBeenCalledWith(61_000);
    expect(consoleError).toHaveBeenCalledWith(
      "[sync-coordinator] maintenance job failed",
      expect.objectContaining({
        jobKey: "blob_gc",
        dueAt: now - 1,
        failedAt: now,
        retryCount: 2,
        nextDueAt: 61_000,
        error: expect.objectContaining({
          name: "Error",
          message: "d1 unavailable",
          stack: expect.any(String),
        }),
      }),
    );
  });

  it("reschedules a due job from the handler nextDueAt even when defer would no-op", async () => {
    const now = 61_000;
    const nextDueAt = now + 24 * 60 * 60 * 1000;
    const job: TestJob = {
      key: "health_summary_flush",
      dueAt: now - 1,
      retryCount: 0,
      lastError: null,
      lastErrorAt: null,
      updatedAt: now - 1,
    };
    const ctx = createTestDurableObjectState(job);
    const scheduler = new CoordinatorMaintenanceScheduler(ctx);
    const deferSpy = vi.spyOn(scheduler, "defer");
    const handlers = {
      socket_expiry: async () => null,
      blob_io: async () => null,
      blob_gc: vi.fn(async () => null),
      health_summary_flush: vi.fn(async () => {
        // Mirrors HealthSyncService: defer is a no-op while the overdue
        // job still exists; drain must persist nextDueAt via rescheduleJob.
        await scheduler.defer("health_summary_flush", nextDueAt, now);
        return nextDueAt;
      }),
    };

    await scheduler.drain(handlers, () => now);

    expect(deferSpy).toHaveBeenCalledWith("health_summary_flush", nextDueAt, now);
    expect(job).toMatchObject({
      key: "health_summary_flush",
      dueAt: nextDueAt,
      retryCount: 0,
      updatedAt: now,
    });
    expect(ctx.storage.setAlarm).toHaveBeenCalledWith(nextDueAt);
  });
});
