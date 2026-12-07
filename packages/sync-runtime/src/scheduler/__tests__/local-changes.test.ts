import { useTestTimers } from "../../test-support/clock/timers";
import { describe, expect, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { it } from "./helpers";

describe("SyncAutoLoop local changes", () => {
  it("waits for a debounced upload before reporting idle after a pull", async ({ sync }) => {
    useTestTimers();
    const onIdle = vi.fn();
    const loop = sync.create({ onIdle, pushDebounceMs: 100 });
    await loop.start();
    onIdle.mockClear();

    loop.notifyLocalChange();
    loop.requestPull();
    await loop.waitForInFlightDrain();
    expect(sync.onPull).toHaveBeenCalledOnce();
    expect(onIdle).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(sync.onPush).toHaveBeenCalledOnce();
    expect(onIdle).toHaveBeenCalledOnce();
  });

  it("keeps local changes pending until a periodic sync is requested", async ({ sync }) => {
    const onSyncDeferred = vi.fn();
    const autoLoop = sync.create({ shouldDeferSyncWork: () => true, onSyncDeferred });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    await Promise.resolve();

    expect(sync.onPush).not.toHaveBeenCalled();
    expect(onSyncDeferred).toHaveBeenCalledTimes(1);

    await autoLoop.syncNow();

    expect(sync.onPush).toHaveBeenCalledTimes(1);
  });

  it("defers failed periodic work instead of retrying it immediately", async ({ sync }) => {
    const onPush = vi.fn(async () => {
      throw new Error("push failed");
    });
    const onSyncDeferred = vi.fn();
    const autoLoop = sync.create({ onPush, shouldDeferSyncWork: () => true, onSyncDeferred });

    await autoLoop.start();
    await autoLoop.syncNow();
    await Promise.resolve();

    expect(onPush).toHaveBeenCalledTimes(1);
    expect(onSyncDeferred).toHaveBeenCalledTimes(1);
  });

  it("receives realtime cursor and storage updates while file sync is deferred", async ({ sync }) => {
    const onStorageStatusChange = vi.fn();

    const autoLoop = sync.create({ shouldDeferSyncWork: () => true, onStorageStatusChange });

    autoLoop.setStorageStatusWatching(true);
    await autoLoop.start();
    sync.callbacks[0]?.onCursorAdvanced(2);
    sync.callbacks[0]?.onStorageStatusUpdated({ storageUsedBytes: 123, storageLimitBytes: 456 });
    await Promise.resolve();

    expect(sync.onPull).not.toHaveBeenCalled();
    expect(sync.onPush).not.toHaveBeenCalled();
    expect(onStorageStatusChange).toHaveBeenLastCalledWith({ storageUsedBytes: 123, storageLimitBytes: 456 });

    await autoLoop.syncNow();

    expect(sync.onPull).toHaveBeenCalledTimes(1);
  });

  it("runs ad-hoc realtime work on the active session", async ({ sync }) => {
    const autoLoop = sync.create();

    await autoLoop.start();
    const result = await autoLoop.withRealtimeSession(async (activeSession) => {
      expect(activeSession).toBe(sync.sessions[0]);
      return "done";
    });

    expect(result).toBe("done");
    expect(sync.callbacks).toHaveLength(1);
  });

  it("debounces local changes into a single push", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 100 });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    autoLoop.notifyLocalChange();
    autoLoop.notifyLocalChange();

    await vi.advanceTimersByTimeAsync(100);

    expect(sync.onPush).toHaveBeenCalledTimes(1);
    expect(sync.onPush).toHaveBeenCalledWith(sync.sessions[0]);
    expect(sync.onPull).toHaveBeenCalledTimes(0);
  });

  it("flushes a debounced push immediately when manual sync is requested", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 1_000 });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    await autoLoop.syncNow();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sync.onPush).toHaveBeenCalledTimes(1);
    expect(sync.onPull).toHaveBeenCalledTimes(1);
  });

  it("pushes file-size blocked mutations unblocked by the current session policy", async ({ sync }) => {
    const unblockFileSizeBlockedMutations = vi.fn(async () => 1);

    const autoLoop = sync.create({ unblockFileSizeBlockedMutations });

    await autoLoop.start();
    await vi.waitFor(() => expect(sync.onPush).toHaveBeenCalled());

    expect(unblockFileSizeBlockedMutations).toHaveBeenCalledWith(sync.sessions[0]);
    expect(sync.onPush).toHaveBeenCalledWith(sync.sessions[0]);
    expect(sync.onPull).toHaveBeenCalledTimes(0);
  });

  it("retries file-size blocked mutations after policy updates", async ({ sync }) => {
    const unblockFileSizeBlockedMutations = vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    const autoLoop = sync.create({ unblockFileSizeBlockedMutations });

    await autoLoop.start();
    sync.callbacks[0]?.onPolicyUpdated(
      { storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 5_000_000 },
      { storageUsedBytes: 24_300_000, storageLimitBytes: 1_000_000_000 },
    );
    await vi.waitFor(() => {
      expect(sync.onPush).toHaveBeenCalledWith(sync.sessions[0]);
    });

    expect(unblockFileSizeBlockedMutations).toHaveBeenCalledTimes(2);
    expect(unblockFileSizeBlockedMutations).toHaveBeenLastCalledWith(sync.sessions[0]);
    expect(sync.onPull).toHaveBeenCalledTimes(0);
  });

  it("reopens the realtime session after file-size unblock initialization fails", async ({ sync }) => {
    useTestTimers();

    const unblockFileSizeBlockedMutations = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient unblock failure"))
      .mockResolvedValueOnce(0);

    const onError = vi.fn();
    const autoLoop = sync.create({ unblockFileSizeBlockedMutations, reconnectDelayMs: 100, onError });

    await autoLoop.start();
    await vi.advanceTimersByTimeAsync(100);

    expect(sync.callbacks).toHaveLength(2);
    expect(unblockFileSizeBlockedMutations).toHaveBeenCalledTimes(2);
    expect(sync.closed).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("SyncAutoLoop in-flight drain", () => {
  it("resolves immediately when nothing is draining", async ({ sync }) => {
    const onIdle = vi.fn();
    const autoLoop = sync.create({ onIdle });

    await autoLoop.start();
    onIdle.mockClear();
    await autoLoop.waitForInFlightDrain();

    expect(autoLoop.hasInFlightWork()).toBe(false);
    expect(sync.onPush).not.toHaveBeenCalled();
    expect(onIdle).not.toHaveBeenCalled();
  });

  it("reports in-flight work while a push is debounced", async ({ sync }) => {
    useTestTimers();
    const autoLoop = sync.create({ pushDebounceMs: 1_000 });

    await autoLoop.start();
    expect(autoLoop.hasInFlightWork()).toBe(false);
    autoLoop.notifyLocalChange();

    expect(autoLoop.hasInFlightWork()).toBe(true);
  });

  it("waits until the current drain finishes", async ({ sync }) => {
    const push = createDeferred<void>();
    const onPush = vi.fn(() => push.promise);
    const autoLoop = sync.create({ onPush, pushDebounceMs: 0 });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    await vi.waitFor(() => {
      expect(onPush).toHaveBeenCalledTimes(1);
    });
    expect(autoLoop.hasInFlightWork()).toBe(true);

    let settled = false;
    const wait = autoLoop.waitForInFlightDrain().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    push.resolve();
    await wait;
    expect(settled).toBe(true);
    expect(autoLoop.hasInFlightWork()).toBe(false);
  });

  it("flushes a debounced push without waiting for the debounce timer", async ({ sync }) => {
    useTestTimers();

    const autoLoop = sync.create({ pushDebounceMs: 1_000 });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    autoLoop.flushDebouncedPush();
    await autoLoop.waitForInFlightDrain();

    expect(sync.onPush).toHaveBeenCalledTimes(1);
  });

  it("does not stop auto sync when an in-flight wait times out", async ({ sync }) => {
    useTestTimers();
    const onPush = vi.fn(
      async () => await new Promise<void>(() => {}),
    );
    const autoLoop = sync.create({ onPush, pushDebounceMs: 0 });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(onPush).toHaveBeenCalledTimes(1);

    const wait = autoLoop.waitForInFlightDrain();
    const timedOut = Promise.race([
      wait.then(() => "completed" as const),
      new Promise<"timeout">((resolve) => {
        setTimeout(() => resolve("timeout"), 2_000);
      }),
    ]);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(timedOut).resolves.toBe("timeout");
    expect(sync.closed).toHaveBeenCalledTimes(0);
    autoLoop.stop();
    expect(sync.closed).toHaveBeenCalledTimes(1);
  });

  it("does not start a deferred drain while waiting for in-flight work", async ({ sync }) => {
    const autoLoop = sync.create({ shouldDeferSyncWork: () => true });

    await autoLoop.start();
    autoLoop.notifyLocalChange();
    expect(autoLoop.hasInFlightWork()).toBe(false);
    autoLoop.flushDebouncedPush();
    await autoLoop.waitForInFlightDrain();

    expect(autoLoop.hasInFlightWork()).toBe(false);
    expect(sync.onPush).not.toHaveBeenCalled();
  });

  it("waits for an already running deferred drain without starting another", async ({ sync }) => {
    const push = createDeferred<void>();
    const onPush = vi.fn(() => push.promise);
    const autoLoop = sync.create({ onPush, shouldDeferSyncWork: () => true });

    await autoLoop.start();
    const syncNow = autoLoop.syncNow();
    await vi.waitFor(() => {
      expect(onPush).toHaveBeenCalledTimes(1);
    });

    const wait = autoLoop.waitForInFlightDrain();
    await Promise.resolve();
    expect(onPush).toHaveBeenCalledTimes(1);

    push.resolve();
    await wait;
    await syncNow;
    expect(onPush).toHaveBeenCalledTimes(1);
  });
});
