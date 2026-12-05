import { expect, it } from "vitest";
import { SyncEngine } from "./index";

const engine = new SyncEngine();

it("stops before the earliest deferred sequence even on the final page", () => {
  expect(engine.checkpoint({ kind: "pull", current: 4, window: [5, 8, 9], deferred: [9, 8], target: 12 }).cursor).toBe(7);
  expect(engine.checkpoint({ kind: "pull", current: 10, window: [8], deferred: [8], target: 12 }).cursor).toBe(10);
});

it("only uses the target after the last complete window", () => {
  expect(engine.checkpoint({ kind: "pull", current: 4, window: [5, 8], deferred: [], target: null }).cursor).toBe(8);
  expect(engine.checkpoint({ kind: "pull", current: 4, window: [5, 8], deferred: [], target: 12 }).cursor).toBe(12);
});
