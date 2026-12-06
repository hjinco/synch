import { expect, it } from "vitest";
import { selectManifest } from "./ownership";

it("resolves managed path ties deterministically across input orders", () => {
  const candidate = (entryId: string, updatedSeq: number) => ({
    entryId, updatedSeq, path: "config.json", managedLive: true, applied: false, contextOnly: false,
  });
  const entries = [candidate("a", 2), candidate("b", 2), candidate("d", 1)];
  for (const order of [entries, [...entries].reverse()]) {
    expect(selectManifest(order)).toEqual(order.map(item => item.entryId === "b" ? "inspect" : "supersede"));
  }
});
