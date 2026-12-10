import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncRuntime, type SyncRuntimeDeps } from "@synch/sync-runtime";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "@synch/sync-runtime/rules";
import { SyncRuntime as WasmRuntime } from "../../src/wasm/bindings.js";
import { createDeferred } from "../support/clock/deferred";
import { testPlatform } from "../support/platform";

const engine = WasmRuntime.prototype;
const unchangedScan = { filesScanned: 1, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 };

describe("SyncRuntime", () => {
  const runtimes: SyncRuntime[] = [];

  function createRuntime(overrides: Partial<SyncRuntimeDeps> = {}) {
    const runtime = new SyncRuntime({
      ...testPlatform(),
      getSyncIntervalMs: () => 0,
      canSync: () => true,
      onPendingChange: () => {},
      ...overrides,
    });
    runtimes.push(runtime);
    return runtime;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const runtime of runtimes.splice(0)) await runtime.dispose();
  });

  it.each([
    { drained: true, pending: false, complete: true },
    { drained: false, pending: false, complete: false },
    { drained: true, pending: true, complete: false },
  ])("reports one-shot completion for drained=$drained and pending=$pending", async ({ drained, pending, complete }) => {
    const runtime = createRuntime();
    vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan);
    const report = vi.fn();
    const start = vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    const sync = vi.spyOn(engine, "syncNow").mockResolvedValue(drained);
    vi.spyOn(engine, "hasPendingMutations").mockResolvedValue(pending);
    const stop = vi.spyOn(engine, "stopAutoSync");
    await expect(runtime.syncOnce(report)).resolves.toEqual({ scan: unchangedScan, complete });
    expect(report).toHaveBeenCalledWith(unchangedScan);
    expect(report).toHaveBeenCalledBefore(start);
    expect(start).toHaveBeenCalledBefore(sync);
    expect(sync).toHaveBeenCalledBefore(stop);
  });

  it("closes the one-shot connection when transfer fails", async () => {
    const runtime = createRuntime();
    vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan);
    vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(engine, "syncNow").mockRejectedValue(new Error("offline"));
    const stop = vi.spyOn(engine, "stopAutoSync");
    await expect(runtime.syncOnce()).rejects.toThrow("offline");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("saves rapid rule changes before draining transfers and scans the latest selection once", async () => {
    const order: string[] = [];
    const drain = vi.spyOn(engine, "flushDebouncedPushAndWaitForInFlight").mockImplementation(async () => {
      order.push("drain");
    });
    vi.spyOn(engine, "hasStore").mockReturnValue(true);
    vi.spyOn(engine, "reconcileOnce").mockImplementation(async () => {
      order.push("scan");
      return { filesScanned: 1, filesQueuedForUpsert: 1, filesQueuedForDelete: 0 };
    });
    vi.spyOn(engine, "syncNow").mockImplementation(async () => {
      order.push("sync");
      return true;
    });
    const runtime = createRuntime();
    const update = () => runtime.updateDeviceFileRules(async (onChange) => {
      onChange();
      order.push("save");
      return true;
    });
    const noChange = () => runtime.updateDeviceFileRules(async () => false);
    const invalidate = vi.spyOn(engine, "invalidateDeviceFileRules");
    await noChange();
    expect(invalidate).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    await Promise.all([update(), update(), noChange()]);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["save", "save", "drain", "scan", "sync"]);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it("keeps realtime connected and reschedules file sync cycles in periodic mode", async () => {
    vi.useFakeTimers();
    vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan);
    vi.spyOn(engine, "waitForLocalMutationWork").mockResolvedValue();
    const syncNow = vi.spyOn(engine, "syncNow").mockResolvedValue(true);
    const startAutoSync = vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(engine, "stopAutoSync").mockImplementation(() => {});
    vi.spyOn(engine, "setStorageStatusWatching").mockImplementation(() => {});
    const runtime = createRuntime({ getSyncIntervalMs: () => 180_000 });

    await runtime.startAutoSync();
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(startAutoSync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(syncNow).toHaveBeenCalledTimes(2);

    runtime.stopAutoSync();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(syncNow).toHaveBeenCalledTimes(2);
  });

  it("runs the queued manual scan even if reporting the previous failure throws", async () => {
    const runtime = createRuntime({
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      onSyncError: () => { throw new Error("reporting failed"); },
    });
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const scan = vi.spyOn(engine, "reconcileOnce")
      .mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        throw new Error("scan failed");
      })
      .mockResolvedValue({ filesScanned: 0, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 });
    const sync = vi.spyOn(engine, "syncNow").mockResolvedValue(true);
    try {
      const first = runtime.syncNow();
      await started.promise;
      const queued = runtime.syncNow();
      release.resolve();
      await expect(first).rejects.toThrow("reporting failed");
      await queued;
      expect(scan).toHaveBeenCalledTimes(2);
      expect(sync).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
    }
  });

  it("waits for startup sync when persisted pending mutations remain", async () => {
    const diagnostics = new InMemorySyncDiagnostics("test");
    const reconcileOnce = vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan);
    const hasPendingMutations = vi.spyOn(engine, "hasPendingMutations").mockResolvedValue(true);
    const startAutoSync = vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    const syncNow = vi.spyOn(engine, "syncNow").mockImplementation(async () => {
      expect(diagnostics.getSnapshot().text).not.toContain("sync_completed");
      return true;
    });

    const runtime = createRuntime({ diagnostics });

    await runtime.startAutoSync();

    expect(startAutoSync).toHaveBeenCalledTimes(1);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(reconcileOnce.mock.invocationCallOrder[0]).toBeLessThan(
      hasPendingMutations.mock.invocationCallOrder[0] ?? 0,
    );
    expect(startAutoSync.mock.invocationCallOrder[0]).toBeLessThan(
      syncNow.mock.invocationCallOrder[0] ?? 0,
    );
    expect(diagnostics.getSnapshot().text).toContain("sync_completed");
  });

  it("does not schedule a startup push when reconcile found no changes and nothing is pending", async () => {
    vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan);
    vi.spyOn(engine, "hasPendingMutations").mockResolvedValue(false);
    vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    const sync = vi.spyOn(engine, "syncNow").mockResolvedValue(true);

    const runtime = createRuntime();

    await runtime.startAutoSync();

    expect(sync).not.toHaveBeenCalled();
  });

  it("resumes an already active auto sync loop without forcing reconnect", async () => {
    vi.spyOn(engine, "startAutoSync").mockResolvedValue(false);
    const resumeAutoSyncConnection = vi.spyOn(engine, "resumeAutoSyncConnection").mockResolvedValue();

    const runtime = createRuntime();

    await runtime.resumeAutoSync();

    expect(resumeAutoSyncConnection).toHaveBeenCalledTimes(1);
  });

  it("starts auto sync on resume when the loop is not active", async () => {
    const startAutoSync = vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    const resumeAutoSyncConnection = vi.spyOn(engine, "resumeAutoSyncConnection").mockResolvedValue();

    const runtime = createRuntime();

    await runtime.resumeAutoSync();

    expect(startAutoSync).toHaveBeenCalledTimes(1);
    expect(resumeAutoSyncConnection).not.toHaveBeenCalled();
  });

  it.each([0, 1000])("discards a stopped scan before transfer (interval %i)", async (interval) => {
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    vi.spyOn(engine, "reconcileOnce").mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return unchangedScan;
    });
    const sync = vi.spyOn(engine, "syncNow").mockResolvedValue(true);
    const runtime = createRuntime({ getSyncIntervalMs: () => interval });
    const request = runtime.syncNow();
    await started.promise;
    runtime.stopAutoSync();
    release.resolve();
    await request;
    expect(sync).not.toHaveBeenCalled();
  });

  it("runs a new session's periodic request after the old scan drains", async () => {
    const started = createDeferred();
    const release = createDeferred();
    const scan = vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan)
      .mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return unchangedScan;
      });
    const sync = vi.spyOn(engine, "syncNow").mockResolvedValue(true);
    const runtime = createRuntime({ getSyncIntervalMs: () => 1000 });
    const old = runtime.syncNow();
    await started.promise;
    runtime.stopAutoSync();
    const current = runtime.syncNow();
    release.resolve();
    await Promise.all([old, current]);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledOnce();
  });

  it("drains periodic work before switching to realtime and cancels the timer", async () => {
    vi.useFakeTimers();
    let interval = 1000;
    const runtime = createRuntime({ getSyncIntervalMs: () => interval });
    vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(engine, "reconcileOnce").mockResolvedValue(unchangedScan);
    const release = createDeferred<boolean>();
    const sync = vi.spyOn(engine, "syncNow").mockResolvedValue(true).mockReturnValueOnce(release.promise);
    const periodic = runtime.startAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    interval = 0;
    const realtime = runtime.startAutoSync();
    expect(sync).toHaveBeenCalledOnce();
    release.resolve(true);
    await Promise.all([periodic, realtime]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(sync).toHaveBeenCalledTimes(2);
  });
});
