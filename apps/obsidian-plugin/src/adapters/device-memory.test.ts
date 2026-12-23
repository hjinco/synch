import { afterEach, describe, expect, it, vi } from "bun:test";
import { Platform } from "obsidian";
import { getSyncMemoryBudget } from "./device-memory";

const original = { ...Platform };
afterEach(() => {
  Object.assign(Platform, original);
  vi.unstubAllGlobals();
});

describe("device RAM detection", () => {
  it("prefers Electron RAM on desktop and converts KiB to bytes", () => {
    Object.assign(Platform, { isDesktop: true, isMobile: false });
    vi.stubGlobal("window", { process: { getSystemMemoryInfo: () => ({ total: 2 * 1024 ** 2 }) } });
    vi.stubGlobal("navigator", { deviceMemory: 4 });
    expect(getSyncMemoryBudget()).toBe(Math.floor(2 * 1024 ** 3 * 0.2));
  });
  it.each([1, 2, 4])(
    "uses the browser signal on a %i GiB mobile device without consulting Electron",
    (memoryGiB) => {
      Object.assign(Platform, { isDesktop: false, isMobile: true });
      const getSystemMemoryInfo = vi.fn();
      vi.stubGlobal("window", { process: { getSystemMemoryInfo } });
      vi.stubGlobal("navigator", { deviceMemory: memoryGiB });
      expect(getSyncMemoryBudget()).toBe(
        Math.min(Math.floor(memoryGiB * 1024 ** 3 * 0.1), 256 * 1024 ** 2),
      );
      expect(getSystemMemoryInfo).not.toHaveBeenCalled();
    },
  );
  it.each([
    [4, 512],
    [8, 1024],
    [32, 1024],
  ])("sizes desktop transfers for %i GiB of RAM", (ram, expected) => {
    Object.assign(Platform, { isDesktop: true, isMobile: false });
    vi.stubGlobal("window", {
      process: { getSystemMemoryInfo: () => ({ total: ram * 1024 ** 2 }) },
    });
    expect(getSyncMemoryBudget()).toBe(expected * 1024 ** 2);
  });
  it("falls back when host RAM APIs are missing or throw", () => {
    Object.assign(Platform, { isDesktop: true, isMobile: false });
    vi.stubGlobal("window", {
      process: {
        getSystemMemoryInfo: () => {
          throw new Error("unavailable");
        },
      },
    });
    vi.stubGlobal("navigator", {});
    expect(getSyncMemoryBudget()).toBe(512 * 1024 ** 2);
    Object.assign(Platform, { isDesktop: false, isMobile: true });
    expect(getSyncMemoryBudget()).toBe(256 * 1024 ** 2);
  });
});
