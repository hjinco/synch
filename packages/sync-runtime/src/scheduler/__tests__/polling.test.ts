import { expect, vi } from "vitest";
import { syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { createDeferred } from "../../test-support/clock/deferred";
import { useTestTimers } from "../../test-support/clock/timers";
import { createAutoLoop, it } from "./helpers";

it("shares a single polling timer, skips overlapping scans and stops cleanly", async ({ store }) => {
  useTestTimers();
  const pending = createDeferred();
  await store.upsertEntry(syncedEntry({ ...testFile("gone"), revision: 1, hash: "old" }));
  const listFiles = vi.fn(async () => {
    await pending.promise;
    return [];
  });
  const notified = createDeferred();
  const notify = vi.fn(() => notified.resolve());
  const loop = createAutoLoop(store, {
    scanner: { listFiles },
    poll: true,
    onLocalChangeQueued: notify,
    onSyncError: error => notified.reject(error),
  });
  await loop.startAutoSync();
  await loop.startAutoSync();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(listFiles).toHaveBeenCalledTimes(1);
  pending.resolve();
  await notified.promise;
  expect(notify).toHaveBeenCalledTimes(1);
  loop.stopAutoSync();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listFiles).toHaveBeenCalledTimes(1);
});
