import { createTestSyncStore } from "../support";
import { SyncRealtimeClient, createRealtimeSession } from "../support/integration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncRuntime, type SyncRuntimeDeps } from "@synch/sync-runtime";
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

  it("reports the scan before opening a one-shot connection", async () => {
    const runtime = createRuntime();
    runtime.setStore(createTestSyncStore());
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
      createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] }),
    );
    const report = vi.fn();
    const result = await runtime.syncOnce(report);
    expect(result.complete).toBe(true);
    expect(report).toHaveBeenCalledWith(result.scan);
    expect(report).toHaveBeenCalledBefore(open);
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

  it("runs a queued manual scan even when reporting the first failure throws", async () => {
    const platform = testPlatform();
    const runtime = createRuntime({
      ...platform,
      getVaultConfigSyncRules: () => ({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true }),
      onSyncError: () => { throw new Error("reporting failed"); },
    });
    runtime.setStore(createTestSyncStore());
    const started = createDeferred();
    const release = createDeferred();
    const scan = vi.spyOn(platform.vaultAdapter, "listFiles").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      throw new Error("scan failed");
    });
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
      createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] }),
    );
    await runtime.resumeAutoSync();
    const first = runtime.syncNow();
    await started.promise;
    const queued = runtime.syncNow();
    release.resolve();
    await expect(first).rejects.toThrow("reporting failed");
    await queued;
    expect(scan).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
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

  it.each([1000])("discards a stopped scan before transfer (interval %i)", async (interval) => {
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


});
