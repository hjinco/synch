import { expect, it } from "vitest";
import { latestManagedOwners } from "./ownership";

it("resolves managed path ties deterministically across input orders", () => {
  const candidate = (entryId: string, updatedSeq: number) => ({ entryId, updatedSeq, path: "config.json" });
  const entries = [candidate("a", 2), candidate("b", 2), candidate("d", 1)];
  for (const order of [entries, [...entries].reverse()]) {
    expect(latestManagedOwners(order)).toEqual([candidate("b", 2)]);
  }
});
