import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { type SyncRealtimeSession } from "../../test-support/remote/session-contracts";
import { createAutoLoop, observeSessions } from "./helpers";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function createSubscriptionsTest(prepareSession?: (session: SyncRealtimeSession, index: number) => void) {
  const store = createTestSyncStore();
  const onStorageStatusChange = vi.fn();
  const onPresenceAvailabilityChanged = vi.fn();
  const onPresenceSessionReset = vi.fn();
  const onError = vi.fn();
  const { callbacks, sessions, realtimeClient } = observeSessions((session, index) => {
    session.watchStorageStatus = vi.fn();
    session.unwatchStorageStatus = vi.fn();
    session.watchPresence = vi.fn();
    session.unwatchPresence = vi.fn();
    session.updatePresence = vi.fn();
    session.clearPresence = vi.fn();
    prepareSession?.(session, index);
  });
  const autoLoop = createAutoLoop(store, {
    realtimeClient,
    onStorageStatusChange,
    onPresenceAvailabilityChanged,
    onPresenceSessionReset,
    onError,
  });
  cleanups.push(async () => {
    autoLoop.stopAutoSync();
    await store.close();
  });
  return {
    autoLoop,
    sessions,
    callbacks,
    onStorageStatusChange,
    onPresenceAvailabilityChanged,
    onPresenceSessionReset,
    onError,
  };
}

describe("SyncRuntime subscriptions", () => {
  it("forwards the selection to the live socket when presence is available", async () => {
    const { autoLoop, sessions, callbacks } = createSubscriptionsTest();
    autoLoop.setPresenceWatching(true);
    await autoLoop.startAutoSync();
    const selection = { anchor: { line: 1, ch: 2 }, head: { line: 3, ch: 4 } };
    callbacks[0]!.onPresenceAvailabilityChanged(true);
    autoLoop.updatePresence("entry-1", selection);
    expect(sessions[0]!.updatePresence).toHaveBeenCalledExactlyOnceWith("entry-1", selection);
  });

  it("restores subscriptions on reconnect and waits for fresh presence availability", async () => {
    const context = createSubscriptionsTest((session, index) => {
      session.presenceSupported = index > 0;
    });
    const { autoLoop, sessions, callbacks } = context;
    autoLoop.setStorageStatusWatching(true);
    autoLoop.setPresenceWatchEntryIds(["entry-1"]);
    autoLoop.setPresenceWatching(true);
    await autoLoop.startAutoSync();
    expect(sessions[0]!.watchPresence).not.toHaveBeenCalled();

    callbacks[0]!.onClose({ code: 1006, reason: "connection closed" });

    expect(context.onStorageStatusChange).toHaveBeenLastCalledWith(null);
    expect(context.onPresenceSessionReset).toHaveBeenCalledTimes(1);
    expect(sessions[0]!.close).toHaveBeenCalledTimes(1);

    await autoLoop.resumeAutoSyncConnection();

    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.watchStorageStatus).toHaveBeenCalledTimes(1);
    expect(sessions[1]!.watchPresence).toHaveBeenCalledExactlyOnceWith(["entry-1"]);
    expect(context.onStorageStatusChange).toHaveBeenLastCalledWith({
      storageUsedBytes: 0,
      storageLimitBytes: 100_000_000,
    });
    const status = { storageUsedBytes: 50, storageLimitBytes: 200 };
    callbacks[1]!.onPolicyUpdated({ storageLimitBytes: 200, maxFileSizeBytes: 100 }, status);
    expect(context.onStorageStatusChange).toHaveBeenLastCalledWith(status);
    autoLoop.setStorageStatusWatching(false);
    expect(context.onStorageStatusChange).toHaveBeenLastCalledWith(null);

    autoLoop.clearPresence();
    expect(sessions[1]!.clearPresence).not.toHaveBeenCalled();
    callbacks[1]!.onPresenceAvailabilityChanged(true);
    autoLoop.clearPresence();
    autoLoop.clearPresence();
    expect(sessions[1]!.clearPresence).toHaveBeenCalledTimes(1);

    autoLoop.stopAutoSync();
    expect(context.onPresenceAvailabilityChanged).toHaveBeenLastCalledWith(false);
    expect(context.onPresenceSessionReset).toHaveBeenCalledTimes(2);
  });

  it("reports subscription errors through the loop error handler", async () => {
    const error = new Error("watch failed");
    const { autoLoop, onError } = createSubscriptionsTest((session) => {
      session.watchPresence = vi.fn(() => { throw error; });
    });
    autoLoop.setPresenceWatching(true);
    await autoLoop.startAutoSync();

    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });
});
