import { describe, expect } from "bun:test";
import { it } from "../support/memory/store-test";
import { queueMutation, syncedEntry } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { wireRuntime, replyToRequest } from "../support/remote/socket";
import { createPushService, createPushSession } from "../support/scenarios/operations";

const conflictTimestamp = () => new Date(2026, 3, 22, 10, 11, 12).getTime();

describe("Push stale revisions", () => {
  it.for([
    { kind: "strings", expectedBaseRevision: "10", receivedBaseRevision: "9" },
    { kind: "unsafe numbers", expectedBaseRevision: 2 ** 53, receivedBaseRevision: 9 },
  ])(
    "keeps a pending delete when wire revisions are $kind",
    async ({ expectedBaseRevision, receivedBaseRevision }, { store }) => {
      await queueMutation(store, {
        mutationId: "delete-note",
        entryId: "note",
        path: "note.md",
        op: "delete",
        baseRevision: 9,
        blobId: null,
        hash: null,
      });
      const errors: unknown[] = [];
      const { runtime, sockets } = await wireRuntime(store, {
        onSyncError: (error) => {
          errors.push(error);
        },
      });
      try {
        await runtime.startAutoSync();
        runtime.notifyLocalChange();
        const push = runtime.drain();
        const socket = sockets[0]!;
        await expect.poll(() => socket.sent.length).toBe(2);
        await replyToRequest(socket, {
          type: "commit_mutations_committed",
          cursor: 0,
          results: [
            {
              status: "rejected",
              mutationId: "delete-note",
              entryId: "note",
              code: "stale_revision",
              message: "Invalid revisions",
              expectedBaseRevision,
              receivedBaseRevision,
            },
          ],
        });
        await push;
        expect(errors).toContainEqual(expect.objectContaining({ code: "stale_revision" }));
        expect(await store.getDirtyEntryMutation("note")).toMatchObject({
          mutationId: "delete-note",
        });
      } finally {
        await runtime.dispose();
      }
    },
  );

  it("refuses to push from a stored cursor that a JavaScript number cannot hold exactly", async ({
    store,
  }) => {
    await queueMutation(store, {
      mutationId: "delete-note",
      entryId: "note",
      path: "note.md",
      op: "delete",
      baseRevision: 9,
      blobId: null,
      hash: null,
    });
    const errors: unknown[] = [];
    const { runtime, sockets } = await wireRuntime(store, {
      onSyncError: (error) => {
        errors.push(error);
      },
    });
    await runtime.startAutoSync();
    expect(errors).toEqual([]);
    expect(sockets[0]?.sent).toHaveLength(1);
    await store.setCursor(2 ** 53);
    runtime.notifyLocalChange();
    await runtime.drain();
    expect(errors).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("Invalid unsigned integer") }),
    );
    expect(sockets[0]?.sent).toHaveLength(1);
    expect(await store.getDirtyEntryMutation("note")).toMatchObject({ mutationId: "delete-note" });
  });

  it("passes nested stale revisions and conditional copy results through Wasm", async ({
    store,
  }) => {
    const revisions = { details: { expectedBaseRevision: 0, receivedBaseRevision: 1 } };
    const hash = await hashBytes(encodeUtf8("local body"));
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-note",
        path: "Welcomed.md",
        blobId: "blob-note-current",
        hash,
      }),
    );
    await queueMutation(store, {
      mutationId: "mutation-note",
      entryId: "entry-note",
      baseRevision: 1,
      blobId: "blob-note-next",
      hash,
      createdAt: 2,
      path: "Welcomed.md",
    });
    const taken = "Welcomed.sync-conflict-20260422-101112.md";
    const written: string[] = [];
    const session = createPushSession(
      async () => {
        throw new Error("unused");
      },
      async (mutations) => ({
        cursor: 0,
        results: mutations.map(({ mutationId, entryId }) => ({
          status: "rejected" as const,
          mutationId,
          entryId,
          code: "stale_revision",
          message: "stale",
          ...revisions,
        })),
      }),
    );
    const service = createPushService(store, {
      fileReader: { readBytes: async () => encodeUtf8("local body") },
      blobClient: { async uploadBlob() {} },
      conflictFileWriter: {
        exists: async (path) => path === taken,
        async mkdir() {},
        async writeBinary() {
          throw new Error("unexpected unconditional write");
        },
        async writeBytesIfAbsent(path) {
          written.push(path);
          return written.length > 1;
        },
      },
      now: conflictTimestamp,
    });
    await service.pushNow(session);
    expect(written).toEqual([
      "Welcomed.sync-conflict-20260422-101112-2.md",
      "Welcomed.sync-conflict-20260422-101112-3.md",
    ]);
    expect(await store.listDirtyEntries()).toEqual([]);
  });
});
