import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { it } from "./helpers";

describe("SyncRuntime local changes", () => {
  it("receives realtime cursor and storage updates while file sync is deferred", async ({ sync }) => {
    const onStorageStatusChange = vi.fn();

    const onSyncDeferred = vi.fn();
    const autoLoop = sync.create({ shouldDeferSyncWork: () => true, onSyncDeferred, onStorageStatusChange });

    autoLoop.setStorageStatusWatching(true);
    await autoLoop.startAutoSync();
    autoLoop.notifyLocalChange();
    expect(onSyncDeferred).toHaveBeenCalledOnce();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    sync.callbacks[0]?.onCursorAdvanced(2);
    sync.callbacks[0]?.onStorageStatusUpdated({ storageUsedBytes: 123, storageLimitBytes: 456 });
    await Promise.resolve();

    expect(sync.onPull).not.toHaveBeenCalled();
    expect(sync.onPush).not.toHaveBeenCalled();
    // The negotiated policy wins over a stale limit in a usage update.
    expect(onStorageStatusChange).toHaveBeenLastCalledWith({ storageUsedBytes: 123, storageLimitBytes: 100_000_000 });

    await autoLoop.syncNow();

    expect(sync.onPull).toHaveBeenCalledTimes(1);
    expect(sync.onPush).toHaveBeenCalledTimes(1);
  });
});

describe("SyncRuntime in-flight drain", () => {
  it("cancels the JS debounce timer when flushing a pending push", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 1_000 });

    await autoLoop.startAutoSync();
    autoLoop.notifyLocalChange();
    await autoLoop.flushDebouncedPushAndWaitForInFlight();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync.onPull).not.toHaveBeenCalled();

    expect(sync.onPush).toHaveBeenCalledTimes(1);
  });
});
