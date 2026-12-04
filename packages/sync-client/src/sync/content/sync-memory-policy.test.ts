import { describe, expect, it } from "vitest";
import { resolveSyncMemoryBudget } from "./sync-memory-policy";

describe("working memory policy", () => {
  it("scales down on low-memory hosts", () => {
    const totalMemoryBytes = 1024 ** 3;
    expect(resolveSyncMemoryBudget({ totalMemoryBytes, isMobile: false })).toBe(Math.floor(totalMemoryBytes * 0.2));
    expect(resolveSyncMemoryBudget({ totalMemoryBytes, isMobile: true })).toBe(Math.floor(totalMemoryBytes * 0.1));
  });
  it("caps admission even when the host reports ample RAM", () => {
    const totalMemoryBytes = 32 * 1024 ** 3;
    expect(resolveSyncMemoryBudget({ totalMemoryBytes, isMobile: false })).toBe(512 * 1024 ** 2);
    expect(resolveSyncMemoryBudget({ totalMemoryBytes, isMobile: true })).toBe(128 * 1024 ** 2);
  });
  it.each([undefined, NaN, Infinity, 0, -1])("falls back when RAM is unavailable (%s)", (totalMemoryBytes) => {
    expect(resolveSyncMemoryBudget({ totalMemoryBytes, isMobile: false })).toBe(512 * 1024 ** 2);
    expect(resolveSyncMemoryBudget({ totalMemoryBytes, isMobile: true })).toBe(128 * 1024 ** 2);
  });
});
