import { describe, expect, it } from "vitest";
import { openRealtimeSession, replyToRequest } from "./helpers";

describe("SyncRealtimeClient listing", () => {
  it("rejects a reply for a different operation even when the request ID matches", async () => {
    const { socket, session } = await openRealtimeSession();
    const pending = session.listEntryVersions({ entryId: "entry-1", before: null, limit: 1 });
    await replyToRequest(socket, { type: "local_vault_detached" }, { type: "list_entry_versions" });
    await expect(pending).rejects.toThrow(
      "list entry versions did not produce an entry_versions_listed response",
    );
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
