import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { useTestTimers } from "../../test-support/clock/timers";
import { ReconcilePolling } from "./lifecycle";

it("shares a single polling timer, skips overlapping scans and stops cleanly", async () => {
  useTestTimers();
  const pending = createDeferred();
  const reconcile = vi.fn(async () => {
    await pending.promise;
    return { filesScanned: 1, filesQueuedForUpsert: 0, filesQueuedForDelete: 1 };
  });
  const notify = vi.fn();
  const polling = new ReconcilePolling({
    active: () => true, enabled: () => true, ready: () => true,
    reconcile, notify, onError: error => { throw error; },
  });
  polling.start();
  polling.start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(reconcile).toHaveBeenCalledTimes(1);
  pending.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(notify).toHaveBeenCalledTimes(1);
  polling.stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcile).toHaveBeenCalledTimes(1);
});
