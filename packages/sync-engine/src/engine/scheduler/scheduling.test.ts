import { expect, it } from "vitest";
import { retryDelay } from "./retry";
import { afterPush, nextWork, scheduleLocalChange } from "./scheduling";

it("pulls first unless recovery needs a path owner to commit", () => {
  expect(nextWork({ push: true, pull: true }, false)).toBe("pull");
  expect(nextWork({ push: true, pull: true }, true)).toBe("push");
  expect(nextWork({ push: false, pull: true }, true)).toBe("pull");
  expect(nextWork({ push: false, pull: false }, false)).toBeNull();
});

it("keeps the displaced pull and stops on quota even with more work", () => {
  const result = { hasMore: true, shouldPullAfterPush: false };
  expect(afterPush(true, result)).toEqual({ kind: "continue", queuePush: true, pullNow: true });
  expect(afterPush(false, { ...result, shouldPullAfterPush: true })).toMatchObject({ pullNow: true });
  expect(afterPush(true, { ...result, stopReason: "storage_quota_exceeded" })).toEqual({
    kind: "stop", reason: "storage_quota_exceeded",
  });
});

it("defers local edits without arming a timer and caps exponential retries", () => {
  expect(scheduleLocalChange(false, false)).toBe("ignore");
  expect(scheduleLocalChange(true, true)).toBe("queue");
  expect(scheduleLocalChange(true, false)).toBe("debounce");
  expect([0, 1, 2, 3].map(attempt => retryDelay(attempt, 100, 350))).toEqual([100, 200, 350, 350]);
});
