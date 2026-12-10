import { describe, expect } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { queueMutation, syncedEntry } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { wireRuntime, replyToRequest } from "../../remote/realtime/__tests__/helpers";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { createPushService, createPushSession } from "./helpers";

const conflictTimestamp = () => new Date(2026, 3, 22, 10, 11, 12).getTime();

describe("Push stale revisions", () => {
  it("keeps a pending delete when the server sends string revisions", async ({ store }) => {
    await queueMutation(store, {
      mutationId: "delete-note", entryId: "note", path: "note.md", op: "delete",
      baseRevision: 9, blobId: null, hash: null,
    });
    const errors: unknown[] = [];
    const { runtime, sockets } = wireRuntime(store, { onSyncError: error => { errors.push(error); } });
    try {
      await runtime.startAutoSync();
      runtime.notifyLocalChange();
      const push = runtime.flushDebouncedPushAndWaitForInFlight();
      const socket = sockets[0]!;
      await expect.poll(() => socket.sent.length).toBe(2);
      await replyToRequest(socket, {
        type: "commit_mutations_committed", cursor: 0,
        results: [{
          status: "rejected", mutationId: "delete-note", entryId: "note",
          code: "stale_revision", message: "Invalid revisions",
          expectedBaseRevision: "10", receivedBaseRevision: "9",
        }],
      });
      await push;
      expect(errors).toContainEqual(expect.objectContaining({ code: "stale_revision" }));
      expect(await store.getDirtyEntryMutation("note")).toMatchObject({ mutationId: "delete-note" });
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps a pending delete when the server sends revisions beyond JavaScript precision", async ({ store }) => {
    await queueMutation(store, {
      mutationId: "delete-note", entryId: "note", path: "note.md", op: "delete",
      baseRevision: 9, blobId: null, hash: null,
    });
    const session = createPushSession(async () => { throw new Error("unused"); }, async () => ({
      cursor: 0,
      results: [{
        status: "rejected", mutationId: "delete-note", entryId: "note", code: "stale_revision",
        message: "Invalid revisions", expectedBaseRevision: 2 ** 53, receivedBaseRevision: 9,
      }],
    }));
    await expect(createPushService(store).pushNow(session)).rejects.toMatchObject({ code: "stale_revision" });
    expect(await store.getDirtyEntryMutation("note")).toMatchObject({ mutationId: "delete-note" });
  });

  it("refuses to push from a stored cursor that a JavaScript number cannot hold exactly", async ({ store }) => {
    await store.setCursor(2 ** 53);
    await queueMutation(store, {
      mutationId: "delete-note", entryId: "note", path: "note.md", op: "delete",
      baseRevision: 9, blobId: null, hash: null,
    });
    const session = createPushSession(async () => { throw new Error("must not commit"); });
    await expect(createPushService(store).pushNow(session)).rejects.toThrow("Invalid unsigned integer");
  });

  it("passes nested stale revisions and conditional copy results through Wasm", async ({ store }) => {
    const revisions = { details: { expectedBaseRevision: 0, receivedBaseRevision: 1 } };
    const hash = await hashBytes(encodeUtf8("local body"));
    await store.upsertEntry(syncedEntry({ entryId: "entry-note", path: "Welcomed.md", blobId: "blob-note-current", hash }));
    await queueMutation(store, {
      mutationId: "mutation-note", entryId: "entry-note", baseRevision: 1, blobId: "blob-note-next", hash,
      createdAt: 2, path: "Welcomed.md",
    });
    const taken = "Welcomed.sync-conflict-20260422-101112.md";
    const written: string[] = [];
    const session = createPushSession(async () => { throw new Error("unused"); }, async (mutations) => ({
      cursor: 0,
      results: mutations.map(({ mutationId, entryId }) => ({
        status: "rejected" as const, mutationId, entryId, code: "stale_revision", message: "stale", ...revisions,
      })),
    }));
    const service = createPushService(store, {
      fileReader: { readBytes: async () => encodeUtf8("local body") },
      blobClient: { async uploadBlob() {} },
      conflictFileWriter: {
        exists: async (path) => path === taken,
        async mkdir() {},
        async writeBinary() { throw new Error("unexpected unconditional write"); },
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
