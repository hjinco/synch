import { wireRuntime } from "../../remote/realtime/__tests__/helpers";
import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { it, seedSizeBlockedMutation } from "./helpers";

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

  it("detaches the vault on the active session", async ({ sync }) => {
    const autoLoop = sync.create();

    await autoLoop.startAutoSync();
    const detach = vi.spyOn(sync.sessions[0], "detachLocalVault");
    await autoLoop.detachLocalVaultFromServer();
    expect(detach).toHaveBeenCalledOnce();
    expect(sync.callbacks).toHaveLength(1);
  });

  it("keeps the latest debounce pending across stale callbacks and waits", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 100 });

    await autoLoop.startAutoSync();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    // A callback already queued by the host can arrive after clearTimeout.
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      autoLoop.notifyLocalChange();
      const previous = schedule.mock.calls.find(([, delay]) => delay === 100)?.[0];
      if (typeof previous !== "function") throw new Error("Missing debounce callback");
      autoLoop.notifyLocalChange();
      previous();
      await autoLoop.waitForSyncWork();
      expect(autoLoop.hasInFlightSyncWork()).toBe(true);
      expect(sync.onPush).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      schedule.mockRestore();
    }

    await vi.advanceTimersByTimeAsync(100);

    expect(sync.onPush).toHaveBeenCalledTimes(1);
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    expect(sync.onPush).toHaveBeenCalledWith(sync.sessions[0]);
    expect(sync.onPull).toHaveBeenCalledTimes(0);
  });

  it("unblocks files using the new limit on the live socket", async ({ store }) => {
    const changed = vi.fn();
    const { runtime, sockets } = wireRuntime(store, {
      onBlockedSyncFilesChange: changed,
      shouldDeferSyncWork: () => true,
    });
    await seedSizeBlockedMutation(store, 4_000_000);
    await runtime.startAutoSync();
    expect(await store.listBlockedDirtyEntriesByReason("file_too_large")).toHaveLength(1);
    sockets[0]!.emitMessage({
      type: "policy_updated",
      policy: { storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 5_000_000 },
      storageStatus: { storageUsedBytes: 24_300_000, storageLimitBytes: 1_000_000_000 },
    });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(await store.listBlockedDirtyEntriesByReason("file_too_large")).toHaveLength(0);
    expect(await store.getDirtyEntryMutation("entry-blocked")).toMatchObject({ mutationId: "mutation-blocked" });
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
