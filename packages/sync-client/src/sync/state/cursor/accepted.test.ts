import { expect, it } from "vitest";
import { getContiguousAcceptedCursor } from "./accepted";

it.each([
  { accepted: [], expected: 10 },
  { accepted: [12], expected: 10 },
  { accepted: [13, 11, 11, 9], expected: 11 },
  { accepted: [13, 11, 12], expected: 13 },
])("only checkpoints contiguous push acknowledgements $accepted", ({ accepted, expected }) => {
  expect(getContiguousAcceptedCursor(10, accepted)).toBe(expected);
});
