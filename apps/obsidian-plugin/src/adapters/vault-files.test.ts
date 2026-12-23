import { SyncStateChangedError, type SyncVaultFile } from "@synch/sync-runtime/vault";
import { describe, expect, it, vi } from "bun:test";

import { createTestPlugin } from "../test-support/test-plugin";
import { DEFAULT_SCAN_CONCURRENCY, scanAdapterFolder, scanAdapterFolders } from "./vault-files";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("scanAdapterFolder", () => {
  it("bounds concurrent adapter.list and adapter.stat calls and scans in parallel", async () => {
    const plugin = createTestPlugin();
    const { adapter } = plugin.app.vault;
    await adapter.mkdir("root");
    for (let d = 0; d < 4; d++) {
      await adapter.mkdir(`root/dir-${d}`);
      for (let f = 0; f < 6; f++) {
        await adapter.write(`root/dir-${d}/file-${f}.md`, `content-${d}-${f}`);
      }
    }

    const origList = adapter.list.bind(adapter);
    const origStat = adapter.stat.bind(adapter);
    let inFlight = 0;
    let peakInFlight = 0;

    vi.spyOn(adapter, "list").mockImplementation(async (path) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await delay(5);
        return await origList(path);
      } finally {
        inFlight--;
      }
    });

    vi.spyOn(adapter, "stat").mockImplementation(async (path) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await delay(5);
        return await origStat(path);
      } finally {
        inFlight--;
      }
    });

    const found: SyncVaultFile[] = [];
    await scanAdapterFolder(adapter, "root", {
      includeFile: () => true,
      onFile: (file) => found.push(file),
      concurrency: 4,
    });

    expect(found).toHaveLength(24);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(DEFAULT_SCAN_CONCURRENCY).toBe(8);
  });

  it("fails fast with SyncStateChangedError when a file disappears mid-scan without unhandled rejections", async () => {
    const plugin = createTestPlugin();
    const { adapter } = plugin.app.vault;
    await adapter.mkdir("root");
    for (let i = 0; i < 12; i++) {
      await adapter.write(`root/file-${i}.md`, `body-${i}`);
    }

    const origStat = adapter.stat.bind(adapter);
    let statCalls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      vi.spyOn(adapter, "stat").mockImplementation(async (path) => {
        if (path === "root") return await origStat(path);
        statCalls++;
        await delay(path.endsWith("file-0.md") ? 1 : 10);
        if (path.endsWith("file-0.md") || path.endsWith("file-1.md")) {
          return null;
        }
        return await origStat(path);
      });

      const found: SyncVaultFile[] = [];
      await expect(
        scanAdapterFolder(adapter, "root", {
          includeFile: () => true,
          onFile: (file) => found.push(file),
          concurrency: 4,
        }),
      ).rejects.toBeInstanceOf(SyncStateChangedError);

      // Wait for other in-flight workers to settle and verify no unhandled rejections or extra starts
      await delay(25);
      expect(unhandled).toEqual([]);
      expect(statCalls).toBeLessThanOrEqual(4);
      expect(found).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("shares a single concurrency bound across multiple roots in scanAdapterFolders", async () => {
    const plugin = createTestPlugin();
    const { adapter } = plugin.app.vault;
    const roots = [".a", ".b", ".c", ".d", ".e"];
    for (const root of roots) {
      await adapter.mkdir(root);
      for (let i = 0; i < 5; i++) {
        await adapter.write(`${root}/f-${i}.md`, "x");
      }
    }

    const origList = adapter.list.bind(adapter);
    const origStat = adapter.stat.bind(adapter);
    let inFlight = 0;
    let peakInFlight = 0;

    vi.spyOn(adapter, "list").mockImplementation(async (path) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await delay(5);
        return await origList(path);
      } finally {
        inFlight--;
      }
    });

    vi.spyOn(adapter, "stat").mockImplementation(async (path) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await delay(5);
        return await origStat(path);
      } finally {
        inFlight--;
      }
    });

    const found: SyncVaultFile[] = [];
    await scanAdapterFolders(adapter, roots, {
      includeFile: () => true,
      onFile: (file) => found.push(file),
      concurrency: 3,
    });

    expect(found).toHaveLength(25);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(3);
  });
});
