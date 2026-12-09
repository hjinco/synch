import { describe, expect, it } from "vitest";
import { openRealtimeSession } from "./helpers";

describe("Realtime subscriptions", () => {
  it("requests storage status watching and handles background storage updates", async () => {
    const storageStatuses: unknown[] = [];
    const { socket, session } = await openRealtimeSession({
      helloPolicy: { storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 3_000_000 },
      callbacks: {
        onStorageStatusUpdated(status) {
          storageStatuses.push(status);
        },
      },
    });

    session.setStorageStatusWatching(true);
    expect(socket.sentMessageAt(1)).toMatchObject({ type: "watch_storage_status" });

    socket.emitMessage({
      type: "storage_status_updated",
      storageStatus: { storageUsedBytes: 12_000_000, storageLimitBytes: 50_000_000 },
    });

    session.setStorageStatusWatching(false);
    expect(socket.sentMessageAt(2)).toMatchObject({ type: "unwatch_storage_status" });

    expect(storageStatuses).toEqual([{ storageUsedBytes: 12_000_000, storageLimitBytes: 1_000_000_000 }]);
  });

  it("forwards presence updates", async () => {
    const updates: Array<{
      presenceId: string;
      userId: string;
      displayName: string;
      selection: { anchor: { line: number; ch: number }; head: { line: number; ch: number } };
    }> = [];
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

    session.setPresenceWatchEntryIds(["entry-1", "entry-2"]);
    session.setPresenceWatching(true);
    session.presenceAvailable(true);
    session.updatePresence("entry-1", { anchor: { line: 1, ch: 2 }, head: { line: 1, ch: 2 } });
    expect(socket.sentMessageAt(1)).toMatchObject({
      type: "watch_presence",
      entryIds: ["entry-1", "entry-2"],
    });
    expect(socket.sentMessageAt(2)).toMatchObject({
      type: "presence_update",
      entryId: "entry-1",
      selection: { anchor: { line: 1, ch: 2 }, head: { line: 1, ch: 2 } },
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
    socket.emitMessage({ type: "presence_availability", enabled: true });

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

  it("marks presence unsupported when the hello acknowledgement omits it", async () => {
    const { socket, session } = await openRealtimeSession({ helloPresenceSupported: "omitted" });

    session.setPresenceWatching(true);
    session.setPresenceWatchEntryIds(["entry-1"]);
    session.updatePresence("entry-1", { anchor: { line: 1, ch: 2 }, head: { line: 1, ch: 2 } });
    session.clearPresence();
    session.setPresenceWatching(false);
    expect(socket.sent).toHaveLength(1);
    session.stopAutoSync();
  });
});
