import { createAdaptiveBudget, createBytesInFlightBudget, createSyncEngine, createTestSyncStore } from "@synch/sync-runtime/testing";
import { expect, it, vi } from "bun:test";
import { createTestContentRuntime, holdFileRead } from "../support/fixtures/content-runtime";
import { testPlatform } from "../support/platform";

const MiB = 1024 ** 2;

it("selects a scheduled profile on request and uses available memory when known", () => {
  const standard = createBytesInFlightBudget();
  const desktop = createAdaptiveBudget(false, undefined, {}, {});
  const mobile = createAdaptiveBudget(true, NaN, {}, {});
  const tiny = createAdaptiveBudget(true, 19, {}, {});
  try {
    expect(standard.resourceLimits).toBeUndefined();
    expect(desktop.resourceLimits?.bytes).toBe(512 * MiB);
    expect(mobile.resourceLimits?.bytes).toBe(256 * MiB);
    expect(tiny.resourceLimits).toMatchObject({ bytes: 1, protectedBytes: 1 });
  } finally {
    for (const budget of [standard, desktop, mobile, tiny]) budget.dispose();
  }
});

it.each([[true, 1024], [false, 4096]] as const)("preserves the full byte ceiling across Wasm (mobile=%s)", (mobile, mib) => {
  const budget = createAdaptiveBudget(mobile, undefined, { bytes: (mib + 1) * MiB }, {});
  try {
    expect(budget.resourceLimits?.bytes).toBe(mib * MiB);
    expect(budget.limit).toBe(mib * MiB);
  } finally {
    budget.dispose();
  }
});

it("rejects invalid caps before clamping, including non-finite values across the Wasm bridge", () => {
  for (const value of [-1, 0, 1.5, NaN, Infinity, -Infinity, 2 ** 53]) {
    expect(() => createAdaptiveBudget(false, 100, { bytes: 1 }, { bytes: value })).toThrow(TypeError);
    expect(() => createAdaptiveBudget(true, undefined, { cpuJobs: value }, {})).toThrow(TypeError);
  }
  const misspelled = { bytes: 100, cpuJob: 1 };
  expect(() => createAdaptiveBudget(false, undefined, misspelled, {})).toThrow(TypeError);
});

it("reads host and caller limits from accessors once when creating the budget", () => {
  let reads = 0;
  class Host {
    get bytes() { reads++; return 16; }
  }
  class Caller {
    get cpuJobs() { reads++; return 1; }
  }
  const budget = createAdaptiveBudget(false, undefined, new Host(), new Caller());
  try {
    expect(budget.resourceLimits).toMatchObject({ bytes: 16, cpuJobs: 1 });
    expect(budget.limit).toBe(16);
    expect(reads).toBe(2);
  } finally {
    budget.dispose();
  }
});

it("rejects an incompatible borrower without changing the existing budget", async () => {
  const byteBudget = createAdaptiveBudget(true, undefined, {}, { bytes: 8 });
  const contentRuntime = createTestContentRuntime({ byteBudget, maxBytesInFlight: 16 });
  try {
    for (const maxBytesInFlight of [7, 8.1, Infinity, NaN]) {
      expect(() => createTestContentRuntime({ byteBudget, maxBytesInFlight })).toThrow(TypeError);
      expect(() => createSyncEngine(testPlatform({ contentRuntime, maxBytesInFlight }))).toThrow(TypeError);
    }
    expect(byteBudget.limit).toBe(8);
    await contentRuntime.hashFile(8, async () => new Uint8Array(8));
  } finally {
    byteBudget.dispose();
  }
});

it("shares one scheduled queue across engines, including a consumer created at full capacity", async () => {
  const host = { bytes: 12, maxBlocks: 1, diskReads: 1 };
  const overrides = { bytes: 10, httpRequests: 3, protectedBytes: 2 };
  const budget = createAdaptiveBudget(false, undefined, host, overrides);
  const first = createTestContentRuntime({ byteBudget: budget });
  const engine = createSyncEngine(testPlatform({ contentRuntime: first }));
  engine.enableAdmissionMetrics();
  const release = await holdFileRead(first, 10);
  host.maxBlocks = 3;
  overrides.bytes = 1024;
  const second = createTestContentRuntime({ byteBudget: budget });
  const peer = createSyncEngine(testPlatform({ contentRuntime: second }));
  const read = vi.fn(async () => new Uint8Array(1));
  try {
    expect(budget.limit).toBe(10);
    expect(budget.resourceLimits).toEqual({
      bytes: 10, protectedBytes: 2, initialBlocks: 1, maxBlocks: 1,
      lookahead: 24, cpuJobs: 8, diskReads: 1, httpRequests: 3,
    });
    await expect(second.hashFile(11, read)).rejects.toThrow("exceeds");
    const pending = second.hashFile(1, read);
    // Wasm polls each submitted hash in a microtask and registers its budget wait.
    await Promise.resolve();
    expect(peer.admissionMetrics()?.admissionWaits).toBe(1);
    expect(read).not.toHaveBeenCalled();
    await release();
    await pending;
    await engine.dispose();
    await first.dispose();
    await second.hashFile(1, read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(peer.admissionMetrics()).toMatchObject({
      peakChargedBytes: 10, admissionGrants: 3, admissionWaits: 1,
      scheduling: {
        peakCpuJobs: 1, peakDiskReads: 1, peakHttpRequests: 0, peakBulkHttpRequests: 0,
        peakBulkPayloads: 0, peakProtectedPayloads: 0, peakWaitingPayloads: 0, targetChanges: 0,
      },
    });
  } finally {
    await release();
    await Promise.all([engine.dispose(), peer.dispose()]);
    budget.dispose();
  }
});

it("allows adaptive HTTP probes within the dispatch window and explicit caps", () => {
  const desktop = createAdaptiveBudget(false, undefined, {}, {});
  const mobile = createAdaptiveBudget(true, undefined, {}, {});
  const capped = createAdaptiveBudget(false, undefined, { httpRequests: 6 }, { httpRequests: 5 });
  try {
    desktop.tuneLocal(true, true);
    mobile.tuneLocal(true, false);
    expect(mobile.resourceLimits).toMatchObject({ bytes: 256 * MiB, cpuJobs: 4, diskReads: 4, httpRequests: 8, initialBlocks: 2, maxBlocks: 2, lookahead: 6 });
    expect(desktop.resourceLimits).toMatchObject({ bytes: 512 * MiB, cpuJobs: 8, diskReads: 8, httpRequests: 32, initialBlocks: 4, maxBlocks: 8, lookahead: 24 });
    expect(capped.resourceLimits?.httpRequests).toBe(5);
    expect(() => createAdaptiveBudget(false, undefined, { httpRequests: 0 }, {})).toThrow(TypeError);
  } finally {
    for (const budget of [desktop, mobile, capped]) budget.dispose();
  }
});

it.each(["desktop", "mobile"] as const)("creates an adaptive %s budget for engine-owned content", async adaptiveProfile => {
  const store = createTestSyncStore(undefined, null);
  const engine = createSyncEngine(testPlatform({ adaptiveProfile, maxBytesInFlight: 32 * MiB }));
  try {
    await engine.attachVault(store, "vault-1");
    engine.enableAdmissionMetrics();
    await engine.reconcileOnce();
    expect(engine.admissionMetrics()?.scheduling?.peakDiskReads).toBeGreaterThan(0);
  } finally {
    await engine.dispose();
    await store.close();
  }
});
