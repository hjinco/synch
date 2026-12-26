import { expect, it } from "bun:test";
import { getStorageDisplayState } from "./storage-warning";

it.each([
  [79, "normal"],
  [80, "approaching_limit"],
  [94, "approaching_limit"],
  [95, "near_limit"],
  [99, "near_limit"],
  [100, "needs_more_storage"],
  [101, "needs_more_storage"],
] as const)("classifies %i%% usage as %s", (storageUsedBytes, expected) => {
  expect(getStorageDisplayState({ storageUsedBytes, storageLimitBytes: 100 })).toBe(expected);
});

it("only warns for missing or unlimited storage when an upload was rejected", () => {
  for (const status of [null, { storageUsedBytes: 50, storageLimitBytes: 0 }]) {
    expect(getStorageDisplayState(status)).toBe("normal");
    expect(getStorageDisplayState(status, true)).toBe("needs_more_storage");
  }
});

it("keeps a rejected upload visible even below the limit", () => {
  expect(getStorageDisplayState({ storageUsedBytes: 10, storageLimitBytes: 100 }, true)).toBe("needs_more_storage");
});
