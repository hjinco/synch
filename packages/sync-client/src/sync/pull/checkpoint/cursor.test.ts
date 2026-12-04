import { expect, it } from "vitest";
import { getSafeCheckpointCursor } from "./cursor";

const items = (...sequences: number[]) => sequences.map(updatedSeq => ({ state: { updatedSeq } }));

it("stops before the earliest deferred sequence even on the final page", () => {
  expect(getSafeCheckpointCursor(4, items(5, 8, 9), items(9, 8), 12)).toBe(7);
  expect(getSafeCheckpointCursor(10, items(8), items(8), 12)).toBe(10);
});

it("only uses the target after the last complete window", () => {
  expect(getSafeCheckpointCursor(4, items(5, 8), [], null)).toBe(8);
  expect(getSafeCheckpointCursor(4, items(5, 8), [], 12)).toBe(12);
});
