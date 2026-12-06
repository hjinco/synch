import { expect, it } from "vitest";
import { Schedule } from "./schedule";

const pushed = { kind: "push" as const, hasMore: false, shouldPullAfterPush: false, stopReason: null };

it("keeps new notifications separate and retries only unfinished work", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  const { generation } = schedule.status();
  schedule.queue("both");
  expect(schedule.beginBatch(generation)).toEqual({ kind: "pull" });
  expect(schedule.advanceBatch(generation, { kind: "pull" })).toEqual({ kind: "push", priorityEntryIds: [] });
  schedule.requeue(["owner"]);
  expect(schedule.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: ["owner"] });
  schedule.queue("pull");
  expect(schedule.advanceBatch(generation, pushed)).toBeNull();
  expect(schedule.status().pendingPull).toBe(true);
});

it("ignores completions from a stopped session", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  const oldRun = schedule.status().generation;
  schedule.dispatch("stop");
  schedule.dispatch("start");
  schedule.queue("push");
  const { generation } = schedule.status();
  expect(schedule.beginBatch(oldRun)).toBeNull();
  expect(schedule.beginBatch(generation + 2 ** 32)).toBeNull();
  expect(schedule.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
  expect(schedule.advanceBatch(oldRun, { ...pushed, hasMore: true, shouldPullAfterPush: true })).toBeNull();
  schedule.requeue();
  expect(schedule.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
  expect(schedule.status().pendingPush).toBe(false);
});

it("keeps a follow-up pull in the current batch while another push waits", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  const { generation } = schedule.status();
  expect(schedule.localChange(true)).toBe("queue");
  expect(schedule.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
  expect(schedule.advanceBatch(generation, { ...pushed, hasMore: true, shouldPullAfterPush: true }))
    .toEqual({ kind: "pull" });
  expect(schedule.status().pendingPush).toBe(true);
});

it("reports a terminal quota error before starting more work", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  const { generation } = schedule.status();
  expect(schedule.beginBatch(generation)).toBeNull();
  schedule.queue("push");
  expect(schedule.beginBatch(generation)).toEqual({ kind: "push", priorityEntryIds: [] });
  expect(schedule.advanceBatch(generation, { ...pushed, stopReason: "storage_quota_exceeded" }))
    .toEqual({ kind: "stop", reason: "storage_quota_exceeded" });
});

it("resets the sync retry delay", () => {
  const schedule = new Schedule();
  expect(schedule.nextRetry(100, 500)).toEqual({ attempt: 1, delayMs: 100 });
  expect(schedule.nextRetry(100, 500)).toEqual({ attempt: 2, delayMs: 200 });
  schedule.resetRetry();
  expect(schedule.nextRetry(100, 500).attempt).toBe(1);
});

it("isolates vaults and ignores late callbacks after freeing a schedule", () => {
  const first = new Schedule();
  const second = new Schedule();
  first.dispatch("start");
  second.dispatch("start");
  const { generation } = first.status();
  first.queue("pull");
  expect(first.shouldYieldPush(generation)).toBe(true);
  expect(second.shouldYieldPush(generation)).toBe(false);
  first.dispose();
  first.dispose();
  expect(first.isCurrent(generation)).toBe(false);
  expect(first.shouldYieldPush(generation)).toBe(true);
  expect(first.advanceBatch(generation, pushed)).toBeNull();
  expect(first.dispatch("connected")).toBeNull();
  expect(first.localChange(true)).toBe("ignore");
  expect(first.status().active).toBe(false);
  expect(() => first.dispatch("start")).toThrow("disposed");
  expect(second.isCurrent(generation)).toBe(true);
  second.dispose();
});
