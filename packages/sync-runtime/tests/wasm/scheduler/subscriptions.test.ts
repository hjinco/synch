import { expect, vi } from "bun:test";
import { useTestTimers } from "../../support/clock/timers";
import { it, observeSessions } from "./helpers";

it("forwards policy and presence callbacks and resets host state on disconnect", async ({
  sync,
}) => {
  const storage = vi.fn();
  const availability = vi.fn();
  const reset = vi.fn();
  const runtime = await sync.create({
    onStorageStatusChange: storage,
    onPresenceAvailabilityChanged: availability,
    onPresenceSessionReset: reset,
  });
  runtime.setStorageStatusWatching(true);
  await runtime.startAutoSync();
  expect(storage).toHaveBeenLastCalledWith({ storageUsedBytes: 0, storageLimitBytes: 100_000_000 });

  const peer = sync.callbacks[0]!;
  const status = { storageUsedBytes: 50, storageLimitBytes: 200 };
  peer.onPolicyUpdated({ storageLimitBytes: 200 }, status);
  expect(storage).toHaveBeenLastCalledWith(status);
  peer.onPresenceAvailabilityChanged(true);
  expect(availability).toHaveBeenLastCalledWith(true);

  peer.onClose({ code: 1006, reason: "connection closed" });
  expect(storage).toHaveBeenLastCalledWith(null);
  expect(availability).toHaveBeenLastCalledWith(false);
  expect(reset).toHaveBeenCalledOnce();
});

it("forwards the original JS subscription error and restores the watch on reconnect", async ({
  sync,
}) => {
  useTestTimers();
  const error = new Error("watch failed");
  const onError = vi.fn();
  const { realtimeClient, sessions } = observeSessions((session) => {
    session.watchPresence =
      sessions.length === 0
        ? () => {
            throw error;
          }
        : vi.fn();
  });
  const runtime = await sync.create({ realtimeClient, onError });
  runtime.setPresenceWatch([]);
  await runtime.startAutoSync();
  expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  runtime.setPresenceWatch(["note"]);
  await vi.advanceTimersToNextTimerAsync();
  expect(sessions).toHaveLength(2);
  const restoredWatch = sessions[1]!.watchPresence;
  expect(restoredWatch).toHaveBeenCalledExactlyOnceWith(["note"]);
  runtime.setPresenceWatch(["note"]);
  expect(restoredWatch).toHaveBeenCalledOnce();
});
