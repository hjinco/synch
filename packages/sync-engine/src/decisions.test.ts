import { expect, it } from "vitest";
import cases from "./decisions.json";
import { getContiguousAcceptedCursor, mergeText3, planPullPath, pushBatchSize } from "./index";

it.each(cases.pullPaths)("plans pull path $input", ({ input, expected }) => {
  const { owner } = input;
  if (owner !== "none" && owner !== "external" && owner !== "moved") throw new Error(owner);
  expect(planPullPath({ ...input, owner })).toBe(expected);
});

it.each(cases.pushBatches)("sizes push batch $input", ({ input, expected }) => {
  expect(pushBatchSize(input)).toBe(expected);
});

it.each(cases.cursors)("checkpoints contiguous acknowledgements $accepted", ({ current, accepted, expected }) => {
  expect(getContiguousAcceptedCursor(current, accepted)).toBe(expected);
});

it.each(cases.merges)("merges text $local and $remote", ({ base, local, remote, expected }) => {
  expect(mergeText3(base, local, remote)).toEqual(expected);
});
