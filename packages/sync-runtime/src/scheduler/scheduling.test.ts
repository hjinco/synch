import { expect, it } from "vitest";
import { Schedule } from "./schedule";

it("runs a priority owner before the displaced pull and keeps later pushes pending", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  const { generation } = schedule.status();
  schedule.queue("both");
  expect(schedule.beginBatch(generation)).toEqual({ kind: "pull" });
  schedule.requeue(["owner"]);
  expect(schedule.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: ["owner"] });
  expect(schedule.advanceBatch(generation, {
    kind: "push", hasMore: true, shouldPullAfterPush: false, stopReason: null,
  })).toEqual({ kind: "pull" });
  expect(schedule.status().pendingPush).toBe(true);
  schedule.dispose();
});

it("defers local edits without arming a timer and keeps retry counters independent", () => {
  const schedule = new Schedule();
  expect(schedule.localChange(false)).toBe("ignore");
  schedule.dispatch("start");
  expect(schedule.localChange(true)).toBe("queue");
  expect(schedule.localChange(false)).toBe("debounce");
  expect(Array.from({ length: 4 }, () => schedule.nextRetry(100, 350).delayMs)).toEqual([100, 200, 350, 350]);
  expect(schedule.nextReconnect(100, 350)).toBe(100);
  schedule.dispatch("stop");
  schedule.dispatch("start");
  expect(schedule.nextRetry(100, 350).attempt).toBe(1);
  expect(schedule.nextReconnect(100, 350)).toBe(200);
  schedule.resetReconnect();
  expect(schedule.nextReconnect(100, 350)).toBe(100);
  schedule.dispose();
});
