import { createAdaptiveBudget, createBytesInFlightBudget, createFixedBudget, createSyncEngine } from "@synch/sync-runtime/testing";
import { expect, it, vi } from "bun:test";
import { createTestContentRuntime, holdFileRead } from "../support/fixtures/content-runtime";
import { testPlatform } from "../support/platform";

const MiB = 1024 ** 2;

it("selects fixed profiles only on request and uses available memory when known", () => {
  const standard = createBytesInFlightBudget();
  const desktop = createFixedBudget(false, undefined, {}, {});
  const mobile = createFixedBudget(true, NaN, {}, {});
  const tiny = createFixedBudget(true, 19, {}, {});
  try {
    expect(standard.fixedLimits).toBeUndefined();
    expect(desktop.fixedLimits?.bytes).toBe(160 * MiB);
    expect(mobile.fixedLimits?.bytes).toBe(64 * MiB);
    expect(tiny.fixedLimits).toMatchObject({ bytes: 1, protectedBytes: 1 });
  } finally {
    for (const budget of [standard, desktop, mobile, tiny]) budget.dispose();
  }
});

it("rejects invalid caps before clamping, including non-finite values across the Wasm bridge", () => {
  for (const value of [-1, 0, 1.5, NaN, Infinity, -Infinity, 2 ** 53]) {
    expect(() => createFixedBudget(false, 100, { bytes: 1 }, { bytes: value })).toThrow(TypeError);
    expect(() => createFixedBudget(true, undefined, { cpuJobs: value }, {})).toThrow(TypeError);
  }
  const misspelled = { bytes: 100, cpuJob: 1 };
  expect(() => createFixedBudget(false, undefined, misspelled, {})).toThrow(TypeError);
});

it("reads host and caller limits from accessors once when creating the budget", () => {
  let reads = 0;
  class Host {
    get bytes() { reads++; return 16; }
  }
  class Caller {
    get cpuJobs() { reads++; return 1; }
  }
  const budget = createFixedBudget(false, undefined, new Host(), new Caller());
  try {
    expect(budget.fixedLimits).toMatchObject({ bytes: 16, cpuJobs: 1 });
    expect(budget.limit).toBe(16);
    expect(reads).toBe(2);
  } finally {
    budget.dispose();
  }
});

it("rejects an incompatible borrower without changing the existing budget", async () => {
  const byteBudget = createFixedBudget(true, undefined, {}, { bytes: 8 });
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

it("shares one fixed queue across engines, including a consumer created at full capacity", async () => {
  const host = { bytes: 12, maxBlocks: 1, diskReads: 1 };
  const overrides = { bytes: 10, httpRequests: 3, protectedBytes: 2 };
  const budget = createFixedBudget(false, undefined, host, overrides);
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
    expect(budget.fixedLimits).toEqual({
      bytes: 10, protectedBytes: 2, initialBlocks: 1, maxBlocks: 1,
      lookahead: 8, cpuJobs: 2, diskReads: 1, httpRequests: 3,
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
    expect(mobile.fixedLimits).toMatchObject({ cpuJobs: 1, diskReads: 1 });
    expect(desktop.fixedLimits?.httpRequests).toBe(11);
    expect(mobile.fixedLimits?.httpRequests).toBe(3);
    expect(capped.fixedLimits?.httpRequests).toBe(5);
    expect(() => createAdaptiveBudget(false, undefined, { httpRequests: 0 }, {})).toThrow(TypeError);
  } finally {
    for (const budget of [desktop, mobile, capped]) budget.dispose();
  }
});
