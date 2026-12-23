import type { PresenceUpdatedPush } from "../../../../src/transport/realtime/contracts";
import { describe, expect, it } from "bun:test";
import { openRealtimeSession } from "../../../support/remote/socket";

describe("Realtime subscriptions", () => {
  it("requests storage status watching and handles background storage updates", async () => {
    const storageStatuses: unknown[] = [];
    const { socket, session } = await openRealtimeSession({
      afterHello: (socket) =>
        socket.emitMessage({
          type: "policy_updated",
          policy: { storageLimitBytes: 1_000_000_000 },
          storageStatus: { storageUsedBytes: 10, storageLimitBytes: 50 },
        }),
      callbacks: {
        onStorageStatusUpdated(status) {
          storageStatuses.push(status);
        },
      },
    });

    session.setStorageStatusWatching(true);
    expect(socket.sentMessageAt(1)).toMatchObject({ type: "watch_storage_status" });

    expect(storageStatuses[storageStatuses.length - 1]).toEqual({
      storageUsedBytes: 10,
      storageLimitBytes: 1_000_000_000,
    });
    storageStatuses.length = 0;
    socket.emitMessage({
      type: "storage_status_updated",
      storageStatus: { storageUsedBytes: 12_000_000, storageLimitBytes: 50_000_000 },
    });

    session.setStorageStatusWatching(false);
    expect(socket.sentMessageAt(2)).toMatchObject({ type: "unwatch_storage_status" });

    expect(storageStatuses).toEqual([
      { storageUsedBytes: 12_000_000, storageLimitBytes: 1_000_000_000 },
    ]);
  });

  it("distinguishes an empty presence watch from unsubscribing and sends only changed sets", async () => {
    const { socket, session } = await openRealtimeSession();
    session.setPresenceWatch([]);
    session.setPresenceWatch(["  ", "a", " b ", "a"]);
    session.setPresenceWatch(["b", "a"]);
    session.setPresenceWatch(null);
    session.setPresenceWatch(null);
    session.setPresenceWatch([]);
    expect(socket.sent).toHaveLength(5);
    expect(socket.sentMessageAt(1)).toMatchObject({ type: "watch_presence", entryIds: [] });
    expect(socket.sentMessageAt(2)).toMatchObject({ type: "watch_presence", entryIds: ["a", "b"] });
    expect(socket.sentMessageAt(3)).toMatchObject({ type: "unwatch_presence" });
    expect(socket.sentMessageAt(4)).toMatchObject({ type: "watch_presence", entryIds: [] });
    session.stopAutoSync();
  });

  it("forwards presence updates", async () => {
    const updates: PresenceUpdatedPush[] = [];
    const cleared: string[] = [];
    const availability: boolean[] = [];
    const { socket, session } = await openRealtimeSession({
      callbacks: {
        onPresenceUpdated(update) {
          updates.push(update);
        },
        onPresenceCleared(presenceId) {
          cleared.push(presenceId);
        },
        onPresenceAvailabilityChanged(enabled) {
          availability.push(enabled);
        },
      },
    });

    session.setPresenceWatch(["entry-1", "entry-2"]);
    socket.emitMessage({ type: "presence_availability", enabled: true });
    const selection = { anchor: { line: 1, ch: 2 }, head: { line: 3, ch: 4 } };
    session.updatePresence("entry-1", selection);
    expect(socket.sentMessageAt(1)).toMatchObject({
      type: "watch_presence",
      entryIds: ["entry-1", "entry-2"],
    });
    expect(socket.sentMessageAt(2)).toMatchObject({
      type: "presence_update",
      entryId: "entry-1",
      selection,
    });
    session.clearPresence();
    expect(socket.sentMessageAt(3)).toMatchObject({ type: "presence_clear" });

    socket.emitMessage({
      type: "presence_updated",
      presenceId: "peer-1",
      entryId: "entry-1",
      userId: "user-2",
      displayName: "Ada",
      selection: { anchor: { line: 3, ch: 4 }, head: { line: 3, ch: 4 } },
    });
    socket.emitMessage({ type: "presence_cleared", presenceId: "peer-1" });

    expect(updates).toEqual([
      {
        presenceId: "peer-1",
        entryId: "entry-1",
        userId: "user-2",
        displayName: "Ada",
        selection: { anchor: { line: 3, ch: 4 }, head: { line: 3, ch: 4 } },
      },
    ]);
    expect(cleared).toEqual(["peer-1"]);
    expect(availability).toEqual([true]);
  });
});
