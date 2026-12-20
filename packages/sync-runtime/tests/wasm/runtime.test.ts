import { createSyncEngine, createTestSyncStore } from "../support";
import { SyncRealtimeClient, createRealtimeSession } from "../support/integration";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { SyncRuntime, type SyncRuntimeDeps } from "@synch/sync-runtime";
import { testPlatform } from "../support/platform";

describe("SyncRuntime", () => {
  const runtimes: Pick<SyncRuntime, "dispose">[] = [];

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
    const runtime = createSyncEngine(testPlatform());
    runtimes.push(runtime);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    const open = vi
      .spyOn(SyncRealtimeClient.prototype, "openSession")
      .mockResolvedValue(
        createRealtimeSession({ pages: [{ cursor: 0, commits: [], hasMore: false }] }),
      );
    const report = vi.fn();
    const result = await runtime.syncOnce(report);
    expect(result.complete).toBe(true);
    expect(report).toHaveBeenCalledWith(result.scan);
    expect(report).toHaveBeenCalledBefore(open);
  });

  it("keeps the rule change callback alive across an asynchronous JS save", async () => {
    const platform = testPlatform();
    const scan = vi.spyOn(platform.vaultAdapter, "listFiles");
    const runtime = createRuntime(platform);
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    await runtime.updateDeviceFileRules(async (changed) => {
      await Promise.resolve();
      changed();
      return false;
    });
    expect(scan).not.toHaveBeenCalled();
    await runtime.updateDeviceFileRules(async (changed) => {
      await Promise.resolve();
      changed();
      return true;
    });
    expect(scan).toHaveBeenCalledOnce();
  });

  it("fires and cancels the JS periodic timer", async () => {
    vi.useFakeTimers();
    const platform = testPlatform();
    const scan = vi.spyOn(platform.vaultAdapter, "listFiles");
    const runtime = createRuntime({ ...platform, getSyncIntervalMs: () => 180_000 });
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    const open = vi.spyOn(SyncRealtimeClient.prototype, "openSession").mockResolvedValue(
      createRealtimeSession({
        pages: Array.from({ length: 4 }, () => ({ cursor: 0, commits: [], hasMore: false })),
      }),
    );
    await runtime.startAutoSync();
    expect(scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
    runtime.stopAutoSync();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("rejects with the original exception thrown by the JS error reporter", async () => {
    const platform = testPlatform();
    const failure = new Error("reporting failed");
    vi.spyOn(platform.vaultAdapter, "listFiles").mockRejectedValue(new Error("scan failed"));
    const runtime = createRuntime({
      ...platform,
      onSyncError: () => {
        throw failure;
      },
    });
    await runtime.attachVault(createTestSyncStore(), "vault-1");
    await expect(runtime.syncNow()).rejects.toBe(failure);
  });
});
