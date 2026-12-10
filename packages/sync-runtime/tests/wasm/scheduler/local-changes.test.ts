import { useTestTimers } from "../../support/clock/timers";
import { describe, expect, vi } from "vitest";
import { it } from "./helpers";

describe("SyncRuntime local changes", () => {
  it("forwards storage updates and the deferred-work notice to the host", async ({ sync }) => {
    const onStorageStatusChange = vi.fn();

    const onSyncDeferred = vi.fn();
    const autoLoop = sync.create({ shouldDeferSyncWork: () => true, onSyncDeferred, onStorageStatusChange });

    autoLoop.setStorageStatusWatching(true);
    await autoLoop.startAutoSync();
    sync.callbacks[0]?.onStorageStatusUpdated({ storageUsedBytes: 123, storageLimitBytes: 456 });
    autoLoop.notifyLocalChange();
    expect(onSyncDeferred).toHaveBeenCalledOnce();
    // The negotiated policy wins over a stale limit in a usage update.
    expect(onStorageStatusChange).toHaveBeenLastCalledWith({ storageUsedBytes: 123, storageLimitBytes: 100_000_000 });
  });
});

describe("SyncRuntime in-flight drain", () => {
  it("cancels the JS debounce timer when flushing a pending push", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 1_000 });

    await autoLoop.startAutoSync();
    const timers = vi.getTimerCount();
    autoLoop.notifyLocalChange();
    expect(vi.getTimerCount()).toBe(timers + 1);
    await autoLoop.flushDebouncedPushAndWaitForInFlight();
    expect(vi.getTimerCount()).toBe(timers);
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
  });
});
