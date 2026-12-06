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

it("uses UTF-16 order for tied owners even when UTF-8 sorts them differently", () => {
  const entry = { path: "config.json", updatedSeq: 1, managedLive: true, applied: false, contextOnly: false };
  expect(selectManifest([
    { ...entry, entryId: "😀" },
    { ...entry, entryId: "\uE000" },
  ])).toEqual(["supersede", "inspect"]);
});
