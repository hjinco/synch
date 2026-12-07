import { describe, expect, it } from "vitest";
import { openRealtimeSession, replyToRequest } from "./helpers";

describe("SyncRealtimeClient listing", () => {
  it("routes reversed replies and keeps local-only fields off the wire", async () => {
    const { socket, session } = await openRealtimeSession();
    const input = { entryId: "a", before: null, limit: 1, localPath: "private.md", requestId: "override" };
    const first = session.listEntryVersions(input);
    const second = session.listEntryVersions({ ...input, entryId: "b" });
    const a = socket.sentMessageAt(1);
    const b = socket.sentMessageAt(2);
    expect(a).toEqual({
      type: "list_entry_versions", entryId: "a", before: null, limit: 1, requestId: expect.any(String),
    });
    expect(a.requestId).not.toBe("override");
    for (const request of [b, a]) {
      socket.emitMessage({
        type: "entry_versions_listed", requestId: request.requestId, entryId: request.entryId,
        versions: [], hasMore: false, nextBefore: null, extra: true,
      });
    }
    for (const [entryId, pending] of [["a", first], ["b", second]] as const) {
      await expect(pending).resolves.toEqual({ entryId, versions: [], hasMore: false, nextBefore: null });
    }
    session.close();
  });

  it("sends entry IDs when recovering old states", async () => {
    const { socket, session } = await openRealtimeSession();
    const pending = session.listEntryStates({
      sinceCursor: 0, targetCursor: null, after: null, limit: 100, entryIds: ["old-entry"],
    });
    await replyToRequest(
      socket,
      {
        type: "entry_states_listed",
        targetCursor: 100,
        totalEntries: 0,
        entries: [],
        hasMore: false,
        nextAfter: null,
      },
      { entryIds: ["old-entry"], sinceCursor: 0 },
    );
    await pending;
    session.close();
  });

  it("lists entry-state delta pages over the realtime session", async () => {
    const { socket, session } = await openRealtimeSession();

    const statesPromise = session.listEntryStates({
      sinceCursor: 3,
      targetCursor: null,
      after: null,
      limit: 100,
    });
    await replyToRequest(
      socket,
      {
        type: "entry_states_listed",
        targetCursor: 10,
        totalEntries: 1,
        hasMore: false,
        nextAfter: null,
        entries: [
          {
            entryId: "entry-1",
            revision: 2,
            blobId: "blob-1",
            encryptedMetadata: "metadata",
            deleted: false,
            updatedSeq: 10,
            updatedAt: 10,
          },
        ],
      },
      { type: "list_entry_states", sinceCursor: 3, targetCursor: null, after: null, limit: 100 },
    );

    await expect(statesPromise).resolves.toMatchObject({
      targetCursor: 10,
      totalEntries: 1,
      hasMore: false,
      entries: [{ entryId: "entry-1", updatedSeq: 10 }],
    });
  });

  it("lists entry history over the realtime session", async () => {
    const { socket, session } = await openRealtimeSession();

    const historyPromise = session.listEntryVersions({ entryId: "entry-1", before: null, limit: 100 });
    await replyToRequest(
      socket,
      {
        type: "entry_versions_listed",
        entryId: "entry-1",
        versions: [
          {
            versionId: "version-1",
            sourceRevision: 2,
            op: "upsert",
            blobId: "blob-1",
            encryptedMetadata: "metadata",
            reason: "auto",
            capturedAt: 4,
          },
        ],
        hasMore: false,
        nextBefore: null,
      },
      { type: "list_entry_versions", entryId: "entry-1", before: null, limit: 100 },
    );

    await expect(historyPromise).resolves.toMatchObject({
      entryId: "entry-1",
      hasMore: false,
      versions: [{ sourceRevision: 2 }],
    });
  });

  it("lists deleted entries over the realtime session", async () => {
    const { socket, session } = await openRealtimeSession();

    const deletedPromise = session.listDeletedEntries({
      before: { deletedAt: 10, entryId: "entry-older-than" },
      limit: 25,
    });
    await replyToRequest(
      socket,
      {
        type: "deleted_entries_listed",
        entries: [
          { entryId: "entry-deleted", revision: 3, encryptedMetadata: "delete-metadata", deletedAt: 9 },
        ],
        hasMore: false,
        nextBefore: null,
      },
      { type: "list_deleted_entries", before: { deletedAt: 10, entryId: "entry-older-than" }, limit: 25 },
    );

    await expect(deletedPromise).resolves.toEqual({
      entries: [
        { entryId: "entry-deleted", revision: 3, encryptedMetadata: "delete-metadata", deletedAt: 9 },
      ],
      hasMore: false,
      nextBefore: null,
    });
  });
});
