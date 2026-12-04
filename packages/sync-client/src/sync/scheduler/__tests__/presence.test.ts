import { describe, expect, vi } from "vitest";
import { createRealtimeClient, it } from "./helpers";

describe("SyncAutoLoop presence", () => {
  it("watches presence after the realtime session is live", async ({ sync }) => {
    const watchPresence = vi.fn();
    const autoLoop = sync.create({
      realtimeClient: createRealtimeClient(undefined, (session) => {
        session.watchPresence = watchPresence;
      }),
    });

    autoLoop.subscriptions.setPresenceWatchEntryIds(["entry-1"]);
    autoLoop.subscriptions.setPresenceWatching(true);
    await autoLoop.start();

    expect(watchPresence).toHaveBeenCalledWith(["entry-1"]);
  });

  it("does not send presence when the server does not advertise support", async ({ sync }) => {
    const watchPresence = vi.fn();
    const autoLoop = sync.create({
      realtimeClient: createRealtimeClient(undefined, (session) => {
        session.presenceSupported = false;
        session.watchPresence = watchPresence;
      }),
    });

    autoLoop.subscriptions.setPresenceWatchEntryIds(["entry-1"]);
    autoLoop.subscriptions.setPresenceWatching(true);
    await autoLoop.start();

    expect(watchPresence).not.toHaveBeenCalled();
  });

  it("does not resend a watch list when only its order changes", async ({ sync }) => {
    const watchPresence = vi.fn();
    const autoLoop = sync.create({
      realtimeClient: createRealtimeClient(undefined, (session) => {
        session.watchPresence = watchPresence;
      }),
    });

    autoLoop.subscriptions.setPresenceWatchEntryIds(["entry-1", "entry-2"]);
    autoLoop.subscriptions.setPresenceWatching(true);
    await autoLoop.start();
    autoLoop.subscriptions.setPresenceWatchEntryIds(["entry-2", "entry-1"]);

    expect(watchPresence).toHaveBeenCalledTimes(1);
  });

  it("resets presence when the auto-sync loop stops", async ({ sync }) => {
    const onPresenceAvailabilityChanged = vi.fn();
    const onPresenceSessionReset = vi.fn();
    const autoLoop = sync.create({ onPresenceAvailabilityChanged, onPresenceSessionReset });

    autoLoop.subscriptions.setPresenceWatching(true);
    await autoLoop.start();
    sync.callbacks[0]?.onPresenceAvailabilityChanged(true);
    autoLoop.stop();

    expect(onPresenceAvailabilityChanged).toHaveBeenLastCalledWith(false);
    expect(onPresenceSessionReset).toHaveBeenCalledTimes(1);
  });
});
