import { describe, expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import type { CommitMutationPayload } from "../../test-support/remote/session-contracts";
import { wireRuntime, replyToRequest } from "../../remote/realtime/__tests__/helpers";
import { createVaultAdapter } from "../../test-support/scenarios/pull";
import { createPushService, createPushSession, staleRevision } from "./helpers";
import { getRemoteStateById } from "../../test-support/entries";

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

  it.each([
    ["top-level", { expectedBaseRevision: 0, receivedBaseRevision: 1 }],
    ["nested", { details: { expectedBaseRevision: 0, receivedBaseRevision: 1 } }],
  ])("creates a conflict copy beside taken names when %s revisions show the server is behind", async (_, revisions) => {
    const store = createTestSyncStore();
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
    await store.close();
  });

  it("creates a conflict copy when stale rejection shows the server is behind", async ({ store }) => {
    const upsertHash = await hashBytes(encodeUtf8("local body"));
    const upsertBlobId = "blob-note-next";
    await store.setCursor(17);
    await store.upsertEntry(
      syncedEntry({
        entryId: "entry-note",
        path: "Welcomed.md",
        blobId: "blob-note-current",
        hash: upsertHash,
      }),
    );
    await queueMutation(store, {
      mutationId: "mutation-note",
      entryId: "entry-note",
      baseRevision: 1,
      blobId: upsertBlobId,
      hash: upsertHash,
      createdAt: 2,
      path: "Welcomed.md",
    });

    const committed: Array<CommitMutationPayload> = [];
    const written: Array<{ path: string; bytes: string }> = [];
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      throw staleRevision(0, 1);
    });
    const service = createPushService(store, {
      fileReader: {
        async readBytes(path) {
          expect(path).toBe("Welcomed.md");
          return new TextEncoder().encode("local body");
        },
      },
      blobClient: { async uploadBlob() {} },
      conflictFileWriter: {
        async exists() {
          return false;
        },
        async mkdir() {},
        async writeBinary(path, content) {
          written.push({ path, bytes: new TextDecoder().decode(content) });
        },
      },
      now: conflictTimestamp,
    });

    await service.pushNow(session);
    expect(committed.map(({ baseRevision }) => baseRevision)).toEqual([1]);
    expect(written).toEqual([{ path: "Welcomed.sync-conflict-20260422-101112.md", bytes: "local body" }]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(17);
    expect((await store.getEntryById("entry-note"))?.revision).toBe(1);
  });

  it("preserves a stale rejected mutation for pull/rebase", async ({ store }) => {
    const upsertHash = await hashBytes(encodeUtf8("local body"));
    const upsertBlobId = "blob-note-next";
    await store.upsertEntry(
      syncedEntry({ ...testFile("note"), revision: 2, blobId: "blob-note-current", hash: upsertHash }),
    );
    await queueMutation(store, {
      mutationId: "mutation-note",
      entryId: "entry-note",
      baseRevision: 2,
      blobId: upsertBlobId,
      hash: upsertHash,
      createdAt: 2,
      path: "Folder/note.md",
    });

    const session = createPushSession(async () => {
      throw staleRevision(3, 2);
    });
    const service = createPushService(store, {
      fileReader: {
        async readBytes(path) {
          expect(path).toBe("Folder/note.md");
          return new TextEncoder().encode("local body");
        },
      },
      blobClient: { async uploadBlob() {} },
    });

    const poll = vi.spyOn(session, "listEntryStates");
    await expect(service.pushNow(session)).rejects.toMatchObject({ code: "stale_revision" });
    expect(poll).toHaveBeenCalled();
    expect(await store.listDirtyEntries()).toMatchObject([
      { mutationId: "mutation-note", entryId: "entry-note", op: "upsert", baseRevision: 2 },
    ]);
  });

  it("keeps accepted batch results when a later rejection throws", async ({ store }) => {
    const noteHash = await hashBytes(encodeUtf8("local note"));
    const taskHash = await hashBytes(encodeUtf8("local task"));
    await store.upsertEntry(
      syncedEntry({ ...testFile("note"), blobId: "blob-note-current", hash: noteHash }),
    );
    await store.upsertEntry(
      syncedEntry({ ...testFile("task"), blobId: "blob-task-current", hash: taskHash }),
    );
    await queueMutation(store, {
      ...testFile("note"),
      mutationId: "mutation-note",
      baseRevision: 1,
      blobId: "blob-note-next",
      hash: noteHash,
      createdAt: 2,
    });
    await queueMutation(store, {
      ...testFile("task"),
      mutationId: "mutation-task",
      baseRevision: 1,
      blobId: "blob-task-next",
      hash: taskHash,
      createdAt: 3,
    });

    const session = createPushSession(
      async () => {
        throw new Error("single commit should not be used");
      },
      async () => ({
        cursor: 2,
        results: [
          { status: "accepted", mutationId: "mutation-note", entryId: "entry-note", cursor: 1, revision: 2 },
          {
            status: "rejected",
            mutationId: "mutation-task",
            entryId: "entry-task",
            code: "unavailable",
            message: "service unavailable",
          },
        ],
      }),
    );
    const service = createPushService(store, {
      fileReader: {
        async readBytes(path) {
          return encodeUtf8(path === "Folder/note.md" ? "local note" : "local task");
        },
      },
      blobClient: { async uploadBlob() {} },
    });

    await expect(service.pushNow(session)).rejects.toMatchObject({ code: "unavailable" });
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
      revision: 2,
      blobId: "blob-note-next",
      hash: noteHash,
    });
    expect(await store.listDirtyEntries()).toMatchObject([
      { mutationId: "mutation-task", entryId: "entry-task" },
    ]);
  });
});
