import { expect } from "bun:test";
import { it } from "../../../support/memory/store-test";
import { SyncRealtimeError } from "../../../../src/transport/realtime/contracts";
import { wireRuntime } from "../../../support/remote/socket";

it.for([true, false])(
  "routes a purge reply to its caller (accepted=%s)",
  async (accepted, { store }) => {
    const errors: unknown[] = [];
    const { runtime, sockets } = await wireRuntime(store, {
      onSyncError: (error) => {
        errors.push(error);
      },
    });
    const entries = [
      { entryId: "entry-1", revision: 3 },
      { entryId: "entry-2", revision: 3 },
    ];
    const pending = runtime.purgeDeletedEntries(entries);
    await expect.poll(() => sockets[0]?.sent.length).toBe(2);
    const socket = sockets[0]!;
    const request = socket.sentMessageAt(1);
    expect(request).toMatchObject({ type: "purge_deleted_entries", entries });
    if (accepted) {
      socket.emitMessage({
        type: "deleted_entries_purged",
        requestId: request.requestId,
        results: [
          { status: "accepted", entryId: "entry-1" },
          {
            status: "rejected",
            entryId: "entry-2",
            code: "stale_revision",
            message: "revision changed",
            expectedRevision: 4,
          },
        ],
      });
      await expect(pending).resolves.toEqual({
        purged: 1,
        failures: [{ entryId: "entry-2", message: "revision changed" }],
      });
    } else {
      socket.emitMessage({
        type: "deleted_entries_purge_failed",
        requestId: request.requestId,
        code: "purge_failed",
        message: "purge failed",
      });
      await expect(pending).rejects.toBeInstanceOf(SyncRealtimeError);
      await expect(pending).rejects.toMatchObject({ code: "purge_failed" });
    }
    expect(errors).toEqual([]);
  },
);
