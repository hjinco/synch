import { expect, it } from "vitest";
import cases from "./decisions.json";
import { SyncEngine } from "./index";

const engine = new SyncEngine();

it.each(cases.pullPaths)("plans pull path $input", ({ input, expected }) => {
  const { owner } = input;
  if (owner !== "none" && owner !== "external" && owner !== "moved") throw new Error(owner);
  expect(engine.resolvePullPath({ ...input, owner })).toBe(expected);
});

it.each(cases.pushBatches)("sizes push batch $input", ({ input, expected }) => {
  expect(engine.pushBatchSize(input)).toBe(expected);
});

it.each(cases.cursors)("checkpoints contiguous acknowledgements $accepted", ({ current, accepted, expected }) => {
  expect(engine.checkpoint({ kind: "push", current, accepted })).toEqual(expected);
});

it.each(cases.merges)("merges text $local and $remote", ({ base, local, remote, expected }) => {
  expect(engine.mergeText(base, local, remote)).toEqual(expected);
});

it.each(cases.pullWindows)("plans dependent pull entries", ({ input, expected }) => {
  expect(engine.planPull(input)).toEqual(expected);
});

it.each(cases.pushSelection)("selects priority push entries", ({ input, expected }) => {
  expect(engine.planPush(input)).toEqual(expected);
});

it.each(cases.reconcile)("reconciles a rename without deleting its source identity", ({ input, expected }) => {
  expect(engine.planReconcile(input)).toEqual(expected);
});
