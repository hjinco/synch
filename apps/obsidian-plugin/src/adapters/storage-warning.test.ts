import { describe, expect, it } from "bun:test";

import {
  getStorageDisplayState,
  isStorageApproachingStatus,
  isStorageFullStatus,
  isStorageWarningStatus,
} from "./storage-warning";

describe("storage warning tiers", () => {
  it("returns normal when storage status is missing or unlimited", () => {
    expect(getStorageDisplayState(null)).toBe("normal");
    expect(getStorageDisplayState({ storageUsedBytes: 50_000_000, storageLimitBytes: 0 })).toBe(
      "normal",
    );
    expect(isStorageApproachingStatus(null)).toBe(false);
    expect(isStorageWarningStatus(null)).toBe(false);
  });

  it("returns normal below 80% usage", () => {
    const status = { storageUsedBytes: 23_700_000, storageLimitBytes: 30_000_000 };
    expect(getStorageDisplayState(status)).toBe("normal");
    expect(isStorageApproachingStatus(status)).toBe(false);
    expect(isStorageWarningStatus(status)).toBe(false);
    expect(isStorageFullStatus(status)).toBe(false);
  });

  it("returns approaching_limit between 80% and 94% usage", () => {
    const at80 = { storageUsedBytes: 24_000_000, storageLimitBytes: 30_000_000 };
    const at94 = { storageUsedBytes: 94, storageLimitBytes: 100 };
    expect(getStorageDisplayState(at80)).toBe("approaching_limit");
    expect(getStorageDisplayState(at94)).toBe("approaching_limit");
    expect(isStorageApproachingStatus(at80)).toBe(true);
    expect(isStorageWarningStatus(at80)).toBe(false);
  });

  it("returns near_limit between 95% and 99% usage", () => {
    const at95 = { storageUsedBytes: 95, storageLimitBytes: 100 };
    const at99 = { storageUsedBytes: 99, storageLimitBytes: 100 };
    expect(getStorageDisplayState(at95)).toBe("near_limit");
    expect(getStorageDisplayState(at99)).toBe("near_limit");
    expect(isStorageWarningStatus(at95)).toBe(true);
    expect(isStorageFullStatus(at95)).toBe(false);
  });

  it("returns needs_more_storage at 100% or higher or when quota exceeded flag is set", () => {
    expect(getStorageDisplayState({ storageUsedBytes: 100, storageLimitBytes: 100 })).toBe(
      "needs_more_storage",
    );
    expect(
      getStorageDisplayState({ storageUsedBytes: 30_400_000, storageLimitBytes: 30_000_000 }),
    ).toBe("needs_more_storage");
    expect(getStorageDisplayState({ storageUsedBytes: 10, storageLimitBytes: 100 }, true)).toBe(
      "needs_more_storage",
    );
    expect(getStorageDisplayState(null, true)).toBe("needs_more_storage");
  });
});
