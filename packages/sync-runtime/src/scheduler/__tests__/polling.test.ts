import { expect, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { useTestTimers } from "../../test-support/clock/timers";
import { createAutoLoop, it } from "./helpers";

it("shares a single polling timer, skips overlapping scans and stops cleanly", async ({ store }) => {
  useTestTimers();
  const pending = createDeferred();
  const reconcile = vi.fn(async () => {
    await pending.promise;
    return { filesScanned: 1, filesQueuedForUpsert: 0, filesQueuedForDelete: 1 };
  });
  const notify = vi.fn();
  const loop = createAutoLoop(store, {
    polling: {
      enabled: () => true,
      ready: () => true,
      reconcile,
      notify,
      onError: error => { throw error; },
    },
  });
  await loop.start();
  await loop.start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(reconcile).toHaveBeenCalledTimes(1);
  pending.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(notify).toHaveBeenCalledTimes(1);
  loop.stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcile).toHaveBeenCalledTimes(1);
});
