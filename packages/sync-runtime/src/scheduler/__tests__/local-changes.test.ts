import { wireRuntime } from "../../remote/realtime/__tests__/helpers";
import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { clearDirtyEntryByMutationId } from "../../test-support/entries";
import { beforeBlockedRead, it, seedSizeBlockedMutation } from "./helpers";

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

  it("counts the JavaScript debounce timer as in-flight work until the session pushes", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 100 });

    await autoLoop.startAutoSync();
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    autoLoop.notifyLocalChange();
    expect(autoLoop.hasInFlightSyncWork()).toBe(true);
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(sync.onPush).toHaveBeenCalledTimes(1);
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    expect(sync.onPush).toHaveBeenCalledWith(sync.sessions[0]);
    expect(sync.onPull).toHaveBeenCalledTimes(0);
  });

  it("pushes newly eligible files on initialization", async ({ sync, store }) => {
    const onBlockedSyncFilesChange = vi.fn();
    const onPush = vi.fn(async () => {
      await clearDirtyEntryByMutationId(store, "mutation-blocked");
    });
    const autoLoop = sync.create({ onPush, onBlockedSyncFilesChange });
    await seedSizeBlockedMutation(store);
    await autoLoop.startAutoSync();
    await vi.waitFor(() => expect(onPush).toHaveBeenCalledWith(sync.sessions[0]));
    expect(onBlockedSyncFilesChange).toHaveBeenCalledOnce();
    expect(sync.onPull).not.toHaveBeenCalled();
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

  it("reopens the realtime session after file-size unblock initialization fails", async ({ sync, store }) => {
    useTestTimers();
    const blockedRead = vi.fn(async () => {}).mockRejectedValueOnce(new Error("transient unblock failure"));
    beforeBlockedRead(store, blockedRead);
    const onError = vi.fn();
    const autoLoop = sync.create({ reconnectDelayMs: 100, onError });

    await autoLoop.startAutoSync();
    await vi.advanceTimersByTimeAsync(100);

    expect(sync.callbacks).toHaveLength(2);
    expect(blockedRead).toHaveBeenCalledTimes(2);
    expect(sync.closed).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("SyncRuntime in-flight drain", () => {
  it.for(["manual", "flush"])("cancels the JS debounce timer on %s", async (mode, { sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 1_000 });

    await autoLoop.startAutoSync();
    autoLoop.notifyLocalChange();
    if (mode === "manual") await autoLoop.syncNow();
    await autoLoop.flushDebouncedPushAndWaitForInFlight();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sync.onPull).toHaveBeenCalledTimes(mode === "manual" ? 1 : 0);

    expect(sync.onPush).toHaveBeenCalledTimes(1);
  });

  it("does not stop auto sync when an in-flight wait times out", async ({ sync }) => {
    useTestTimers();
    const push = createDeferred<void>();
    const onPush = vi.fn(() => push.promise);
    const autoLoop = sync.create({ onPush, pushDebounceMs: 0 });

    await autoLoop.startAutoSync();
    autoLoop.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(onPush).toHaveBeenCalledTimes(1);

    const wait = autoLoop.flushDebouncedPushAndWaitForInFlight();
    const timedOut = Promise.race([
      wait.then(() => "completed" as const),
      new Promise<"timeout">((resolve) => {
        setTimeout(() => resolve("timeout"), 2_000);
      }),
    ]);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(timedOut).resolves.toBe("timeout");
    expect(sync.closed).toHaveBeenCalledTimes(0);
    expect(autoLoop.hasInFlightSyncWork()).toBe(true);
    push.resolve();
    await wait;
    expect(autoLoop.hasInFlightSyncWork()).toBe(false);
    autoLoop.stopAutoSync();
    expect(sync.closed).toHaveBeenCalledTimes(1);
  });
});
