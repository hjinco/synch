import { expect, it } from "vitest";
import { findLatestManagedEntryByPath } from "./ownership";

it("resolves managed path ties deterministically and ignores historical deletes", () => {
  const candidate = (entryId: string, updatedSeq: number, deleted = false) => ({
    state: { entryId, updatedSeq, deleted }, metadata: { path: "config.json" },
  });
  const entries = [candidate("a", 2), candidate("b", 2), candidate("c", 3, true), candidate("d", 1)];
  for (const order of [entries, [...entries].reverse()]) {
    expect(findLatestManagedEntryByPath(() => true, order).get("config.json")).toBe("b");
    expect(findLatestManagedEntryByPath(undefined, order).size).toBe(0);
  }
});
