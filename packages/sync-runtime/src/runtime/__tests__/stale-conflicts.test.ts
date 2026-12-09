import "../../test-support/adapter";
import { testPull } from "../../test-support/operations";
import { describe, expect } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { it } from "../../test-support/memory/store-test";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { queueMutation, syncedEntry, testFile } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import type { CommitMutationPayload } from "../../realtime-contracts";
import { openRealtimeSession, replyToRequest } from "../../remote/realtime/__tests__/helpers";
import {
  arrangePendingUpsertWithCachedBase,
  createVaultAdapter,
  encryptedBlobs,
  encryptRemoteMetadata,
  pullResult,
  singlePageSession,
} from "../../test-support/scenarios/pull";
import {
  createPushService,
  createPushSession,
  createToken,
  ignoreProgress,
  pushResult,
  staleRevision,
  TEST_VAULT_KEY,
} from "./helpers";
import { getLocalStateById, getRemoteStateById } from "../../test-support/entries";

const conflictTimestamp = () => new Date(2026, 3, 22, 10, 11, 12).getTime();

describe("Push stale revisions", () => {
  it("keeps a pending delete when the server sends string revisions", async ({ store }) => {
    await queueMutation(store, {
      mutationId: "delete-note", entryId: "note", path: "note.md", op: "delete",
      baseRevision: 9, blobId: null, hash: null,
    });
    const { socket, session } = await openRealtimeSession();
    try {
      const push = createPushService(store).pushPendingMutations(session);
      await expect.poll(() => socket.sent.length).toBe(2);
      await replyToRequest(socket, {
        type: "commit_mutations_committed", cursor: 0,
        results: [{
          status: "rejected", mutationId: "delete-note", entryId: "note",
          code: "stale_revision", message: "Invalid revisions",
          expectedBaseRevision: "10", receivedBaseRevision: "9",
        }],
      });
      await expect(push).rejects.toMatchObject({ code: "stale_revision" });
      expect(await store.getDirtyEntryMutation("note")).toMatchObject({ mutationId: "delete-note" });
    } finally {
      session.close();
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
    await expect(createPushService(store).pushPendingMutations(session)).rejects.toMatchObject({ code: "stale_revision" });
    expect(await store.getDirtyEntryMutation("note")).toMatchObject({ mutationId: "delete-note" });
  });

  it("refuses to push from a stored cursor that a JavaScript number cannot hold exactly", async ({ store }) => {
    await store.setCursor(2 ** 53);
    await queueMutation(store, {
      mutationId: "delete-note", entryId: "note", path: "note.md", op: "delete",
      baseRevision: 9, blobId: null, hash: null,
    });
    const session = createPushSession(async () => { throw new Error("must not commit"); });
    await expect(createPushService(store).pushPendingMutations(session)).rejects.toThrow("Invalid unsigned integer");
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
        async writeBinary(path) { written.push(path); },
      },
      now: conflictTimestamp,
    });
    await expect(service.pushPendingMutations(session)).resolves.toMatchObject({ conflictsCreated: 1 });
    expect(written).toEqual(["Welcomed.sync-conflict-20260422-101112-2.md"]);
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

    await expect(service.pushPendingMutations(session)).resolves.toEqual(
      pushResult({ cursor: 17, conflictsCreated: 1 }),
    );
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

    await expect(service.pushPendingMutations(session)).resolves.toEqual(
      pushResult({
        mutationsRequeued: 1,
        shouldPullAfterPush: true,
        hasMore: true,
        staleMutations: [{ entryId: "entry-note", baseRevision: 2 }],
      }),
    );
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

    await expect(service.pushPendingMutations(session)).rejects.toMatchObject({ code: "unavailable" });
    expect(await getRemoteStateById(store, "entry-note")).toMatchObject({
      revision: 2,
      blobId: "blob-note-next",
      hash: noteHash,
    });
    expect(await store.listDirtyEntries()).toMatchObject([
      { mutationId: "mutation-task", entryId: "entry-task" },
    ]);
  });

  it("rebases a clean text pending mutation after pull and retries push from the new base", async ({
    store,
  }) => {
    const path = "Folder/note.md";
    const entryId = "entry-note";
    const baseText = "Title\n\noriginal line\n";
    const localText = "Title\n\nlocal line\n";
    const remoteText = "Remote title\n\noriginal line\n";
    const mergedText = "Remote title\n\nlocal line\n";
    const baseHash = await hashBytes(encodeUtf8(baseText));
    const localHash = await hashBytes(encodeUtf8(localText));
    const remoteHash = await hashBytes(encodeUtf8(remoteText));
    const mergedHash = await hashBytes(encodeUtf8(mergedText));
    const adapter = createVaultAdapter({ [path]: localText });

    await store.setCursor(8);
    await arrangePendingUpsertWithCachedBase(store, {
      entryId,
      path,
      baseRevision: 2,
      baseBlobId: "blob-base",
      baseHash,
      baseBytes: encodeUtf8(baseText),
      localBlobId: "blob-local",
      localHash,
      createdAt: 2,
    });

    const pullSession = singlePageSession(9, [
      {
        cursor: 9,
        entryId,
        op: "upsert",
        revision: 3,
        baseRevision: 2,
        blobId: "blob-remote",
        encryptedMetadata: await encryptRemoteMetadata({
          entryId,
          revision: 3,
          blobId: "blob-remote",
          path,
          hash: remoteHash,
        }),
        committedAt: 9,
        committedByUserId: "user-1",
        committedByLocalVaultId: "remote-vault-2",
      },
    ]);
    const pullService = testPull({
      contentRuntime: createTestContentRuntime(),
      getSyncToken: async () => createToken(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
      vaultAdapter: adapter,
      blobClient: await encryptedBlobs({ "blob-remote": remoteText }),
      onProgress: ignoreProgress,
    });

    await expect(pullService.pullOnce(pullSession)).resolves.toEqual(
      pullResult({ cursor: 9, entriesApplied: 1, filesWritten: 1 }),
    );

    const rebased = await store.getDirtyEntryMutation(entryId);
    expect(adapter.text(path)).toBe(mergedText);
    expect(rebased).toMatchObject({
      entryId,
      op: "upsert",
      baseRevision: 3,
      baseBlobId: "blob-remote",
      baseHash: remoteHash,
      hash: mergedHash,
    });
    expect(await getRemoteStateById(store, entryId)).toMatchObject({
      revision: 3,
      blobId: "blob-remote",
      hash: remoteHash,
    });
    expect(await getLocalStateById(store, entryId)).toMatchObject({
      path,
      blobId: rebased?.blobId,
      hash: mergedHash,
    });

    const committed: CommitMutationPayload[] = [];
    const pushSession = createPushSession(async (mutation) => {
      committed.push(mutation);
      return { cursor: 10, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const pushService = createPushService(store, {
      fileReader: {
        async readBytes(readPath) {
          expect(readPath).toBe(path);
          const bytes = adapter.bytes(readPath);
          if (!bytes) {
            throw new Error(`missing local bytes for ${readPath}`);
          }
          return bytes;
        },
      },
      blobClient: { async uploadBlob() {} },
    });

    await expect(pushService.pushPendingMutations(pushSession)).resolves.toEqual(
      pushResult({ cursor: 10, mutationsPushed: 1, filesCreatedOrUpdated: 1 }),
    );
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      mutationId: rebased?.mutationId,
      entryId,
      op: "upsert",
      baseRevision: 3,
      blobId: rebased?.blobId,
    });
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await getRemoteStateById(store, entryId)).toMatchObject({ revision: 4, hash: mergedHash });
    expect(await store.getCursor()).toBe(10);
  });
});
