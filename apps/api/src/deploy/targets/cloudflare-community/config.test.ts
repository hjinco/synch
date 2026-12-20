import { describe, expect, it } from "vitest";
import { readVersionHistoryRetentionDays } from "./config";

describe("readVersionHistoryRetentionDays", () => {
  const selfHosted = (value?: number | string) => ({
    VERSION_HISTORY_RETENTION_DAYS: value,
  });

  it("leaves retention to the plan default when unset", () => {
    expect(readVersionHistoryRetentionDays(selfHosted())).toBeUndefined();
  });

  it("accepts whole days from wrangler vars as strings or numbers", () => {
    expect(readVersionHistoryRetentionDays(selfHosted("90"))).toBe(90);
    expect(readVersionHistoryRetentionDays(selfHosted(90))).toBe(90);
    expect(readVersionHistoryRetentionDays(selfHosted(36_500))).toBe(36_500);
  });

  it("rejects values the Bun runtime would reject", () => {
    for (const value of ["", " ", "0", "-1", "1.5", "36501", "ninety", 1.5, 0]) {
      expect(() => readVersionHistoryRetentionDays(selfHosted(value))).toThrow(
        /VERSION_HISTORY_RETENTION_DAYS/,
      );
    }
  });
});
