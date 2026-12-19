import { createHash } from "node:crypto";
import { SyncContentRuntime } from "@synch/sync-runtime/content";
import { createFixedBudget, createTestSyncStore, InMemoryVaultAdapter } from "@synch/sync-runtime/testing";
import type { TestVault } from "@synch/sync-testkit/account";
import { expect, onTestFinished } from "vitest";
import { Device } from "../harness/device";

export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Same two-block vector as sync-runtime's manifest tests.
export function sample() {
  let x = 0x13579bdf;
  return Uint8Array.from({ length: 4_764_300 }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 24;
  });
}

export class SnapshotVault extends InMemoryVaultAdapter {
  readonly blockReader = "snapshot";
  readonly blockWrites = { create: true };
  readonly reads: string[] = [];
  async statFile(path: string) {
    const file = (await this.listFiles()).find(file => file.path === path);
    return file ? { size: file.size, mtime: file.mtime } : null;
  }
  override async readBytes(path: string) {
    this.reads.push(path);
    return super.readBytes(path);
  }
  async writeBytesIfAbsent(path: string, bytes: Uint8Array) {
    if (await this.exists(path)) return false;
    await this.writeBinary(path, bytes);
    return true;
  }
}

export async function wasm(baseUrl: string, remote: TestVault, vault = new SnapshotVault(), store = createTestSyncStore(undefined, null)) {
  const budget = createFixedBudget(true, undefined, {}, {});
  const content = new SyncContentRuntime({ byteBudget: budget });
  const device = new Device("snapshot", baseUrl, remote, remote.key, vault, store, content);
  device.runtime.enableAdmissionMetrics();
  const http = device.network.httpClient;
  const request = http.request.bind(http);
  let outstanding = 0;
  http.request = async input => {
    outstanding++;
    try { return await request(input); } finally { outstanding--; }
  };
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      try { await device.close(); } finally { await content.dispose(); }
      expect(device.runtime.hasInFlightSyncWork()).toBe(false);
      await expect.poll(() => outstanding).toBe(0);
      await expect.poll(() => (budget as typeof budget & { isIdle(): boolean }).isIdle()).toBe(true);
    } finally { budget.dispose(); }
  }
  onTestFinished(close);
  await device.initialize(remote);
  function check() {
    const metrics = device.runtime.admissionMetrics()!;
    expect(metrics.peakChargedBytes).toBeLessThanOrEqual(64 * 1024 ** 2);
    expect(metrics.peakLegacyOverageBytes).toBe(0);
    expect(metrics.stageTimings?.http.calls).toBeGreaterThan(0);
    expect(device.errors).toEqual([]);
  }
  return { device, vault, store, budget, content, close, check };
}
