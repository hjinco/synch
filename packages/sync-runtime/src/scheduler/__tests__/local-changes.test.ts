import { useTestTimers } from "../../test-support/clock/timers";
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
    autoLoop.notifyLocalChange();
    await autoLoop.flushDebouncedPushAndWaitForInFlight();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync.onPull).not.toHaveBeenCalled();

    expect(sync.onPush).toHaveBeenCalledTimes(1);
  });
});
