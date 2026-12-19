import { expect, vi } from "bun:test";
import { it, observeSessions } from "./helpers";

it("forwards policy and presence callbacks and resets host state on disconnect", async ({ sync }) => {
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
  peer.onPolicyUpdated({ storageLimitBytes: 200, maxFileSizeBytes: 100 }, status);
  expect(storage).toHaveBeenLastCalledWith(status);
  peer.onPresenceAvailabilityChanged(true);
  expect(availability).toHaveBeenLastCalledWith(true);

  peer.onClose({ code: 1006, reason: "connection closed" });
  expect(storage).toHaveBeenLastCalledWith(null);
  expect(availability).toHaveBeenLastCalledWith(false);
  expect(reset).toHaveBeenCalledOnce();
});

it("forwards the original JS subscription error", async ({ sync }) => {
  const error = new Error("watch failed");
  const onError = vi.fn();
  const { realtimeClient } = observeSessions(session => {
    session.watchPresence = () => { throw error; };
  });
  const runtime = await sync.create({ realtimeClient, onError });
  runtime.setPresenceWatching(true);
  await runtime.startAutoSync();
  expect(onError).toHaveBeenCalledExactlyOnceWith(error);
});
