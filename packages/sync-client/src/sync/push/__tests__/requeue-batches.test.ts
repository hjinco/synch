import { SyncEngine } from "@synch/sync-engine";
import { describe, expect } from "vitest";
import { createTestContentRuntime } from "../../../test-support/fixtures/content-runtime";
import { queueMutation, syncedEntry, testFile } from "../../../test-support/fixtures/sync";
import { it } from "../../../test-support/memory/store-test";
import { encodeUtf8, hashBytes } from "../../content/content";
import { decryptSyncBlob } from "../../crypto/crypto";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { SyncEventRecorder } from "../../local/events/recorder";
import type { CommitMutationPayload } from "../../remote/realtime/protocol";
import { SyncRealtimeError } from "../../remote/realtime/protocol";
import { createPushService, createPushSession, pushResult, putTestBaseBlob, TEST_VAULT_KEY } from "./helpers";

describe("SyncPushService requeue and batches", () => {
  it("rebases a newer local edit that lands while an older push is being accepted", async ({ store }) => {
    const path = "Folder/note.md";
    const baseHash = await hashBytes(encodeUtf8("base body"));
    const pushedHash = await hashBytes(encodeUtf8("pushed body"));
    const newerHash = await hashBytes(encodeUtf8("newer body"));
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-note", path, blobId: "blob-base", hash: baseHash }),
    );
    await putTestBaseBlob(store, { blobId: "blob-base", hash: baseHash, bytes: encodeUtf8("base body") });

    const recorder = new SyncEventRecorder({
      engine: new SyncEngine(),
      contentRuntime: createTestContentRuntime(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
    });
    await recorder.recordUpsert(path, encodeUtf8("pushed body"));

    let currentBody = "pushed body";
    let firstCommitAccepted = false;
    let nextCursor = 0;
    const committed: CommitMutationPayload[] = [];
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      if (mutation.baseRevision !== committed.length) {
        throw new SyncRealtimeError("stale_revision", "stale revision");
      }

      if (!firstCommitAccepted) {
        firstCommitAccepted = true;
        currentBody = "newer body";
        await recorder.recordUpsert(path, encodeUtf8("newer body"));
      }

      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const service = createPushService(store, {
      fileReader: {
        async readBytes(readPath) {
          expect(readPath).toBe(path);
          return encodeUtf8(currentBody);
        },
      },
      blobClient: { async uploadBlob() {} },
    });

    const result = await service.pushPendingMutations(session);

    expect(result.conflictsCreated).toBe(0);
    expect(result.mutationsPushed).toBe(2);
    expect(committed.map((mutation) => mutation.baseRevision)).toEqual([1, 2]);
    expect(committed[0]?.blobId).not.toBe(committed[1]?.blobId);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getRemoteStateById("entry-note")).toMatchObject({ revision: 3, hash: newerHash });
    expect(await store.getLocalStateById("entry-note")).toMatchObject({ path, hash: newerHash });
    expect(await store.getEntryById("entry-note")).toMatchObject({ revision: 3, hash: newerHash });
    expect(pushedHash).not.toBe(newerHash);
  });

  it.for(["note.md", "video.mp4"])("uploads %s once when it moves during a push", async (name, { store }) => {
    const oldPath = `Folder/${name}`;
    const nextPath = name;
    const baseHash = await hashBytes(encodeUtf8("base body"));
    const body = encodeUtf8("same body");
    const hash = await hashBytes(body);
    await store.upsertEntry(
      syncedEntry({ entryId: "entry-note", path: oldPath, blobId: "blob-base", hash: baseHash }),
    );
    await putTestBaseBlob(store, { blobId: "blob-base", hash: baseHash, bytes: encodeUtf8("base body") });

    const recorder = new SyncEventRecorder({
      engine: new SyncEngine(),
      contentRuntime: createTestContentRuntime(),
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
    });
    await recorder.recordUpsert(oldPath, body);

    const uploads: string[] = [];
    let currentPath = oldPath;
    let firstCommitAccepted = false;
    let nextCursor = 0;
    const committed: CommitMutationPayload[] = [];
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      if (!firstCommitAccepted) {
        firstCommitAccepted = true;
        currentPath = nextPath;
        await recorder.recordRename(oldPath, nextPath, body);
      }

      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const service = createPushService(store, {
      fileReader: {
        async readBytes(readPath) {
          expect(readPath).toBe(currentPath);
          return body;
        },
      },
      blobClient: { async uploadBlob(_vault, blobId) { uploads.push(blobId); } },
    });

    const result = await service.pushPendingMutations(session);

    expect(result.conflictsCreated).toBe(0);
    expect(result.mutationsPushed).toBe(2);
    expect(uploads).toEqual([committed[0]?.blobId]);
    expect(committed[1]?.blobId).toBe(committed[0]?.blobId);
    expect(committed.map((mutation) => mutation.baseRevision)).toEqual([1, 2]);
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getRemoteStateById("entry-note")).toMatchObject({ path: nextPath, revision: 3, hash });
    expect(await store.getLocalStateById("entry-note")).toMatchObject({ path: nextPath, hash });
  });

  it("pushes a changed upsert after requeueing it in the same drain", async ({ store }) => {
    const staleHash = await hashBytes(encodeUtf8("stale body"));
    const currentHash = await hashBytes(encodeUtf8("current body"));
    await store.upsertEntry(
      syncedEntry({ ...testFile("note"), revision: 0, blobId: "blob-stale", hash: staleHash }),
    );
    await queueMutation(store, {
      ...testFile("note"),
      mutationId: "mutation-stale",
      blobId: "blob-stale",
      hash: staleHash,
    });

    const committed: Array<CommitMutationPayload> = [];
    const uploaded: Array<{ blobId: string; bytes: Uint8Array }> = [];
    let nextCursor = 0;
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      nextCursor += 1;
      return { cursor: nextCursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const logs = new InMemorySyncDiagnostics("test");
    const service = createPushService(store, {
      diagnostics: logs,
      fileReader: {
        async readBytes(path) {
          expect(path).toBe("Folder/note.md");
          return new TextEncoder().encode("current body");
        },
      },
      blobClient: {
        async uploadBlob(_vaultId, blobId, bytes) {
          uploaded.push({ blobId, bytes });
        },
      },
    });

    const result = await service.pushPendingMutations(session);

    const verification = logs
      .getSnapshot()
      .text.split("\n")
      .filter((line) => line.includes('stage="verify"'));
    expect(verification.map((line) => line.match(/status="(\w+)"/)?.[1])).toEqual([
      "started", "failed", "started", "completed",
    ]);
    expect(result).toEqual(
      pushResult({ cursor: 1, mutationsPushed: 1, mutationsRequeued: 1, filesCreatedOrUpdated: 1 }),
    );
    expect(committed).toHaveLength(1);
    expect(committed[0]?.mutationId).not.toBe("mutation-stale");
    expect(committed[0]?.blobId).not.toBe("blob-stale");
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.blobId).toBe(committed[0]?.blobId);
    expect(await store.getCursor()).toBe(1);
    await expect(
      decryptSyncBlob(TEST_VAULT_KEY, uploaded[0]?.bytes ?? new Uint8Array(), {
        blobId: uploaded[0]?.blobId ?? "",
      }),
    ).resolves.toEqual(new TextEncoder().encode("current body"));
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getEntryByPath("Folder/note.md")).toEqual({
      entryId: "entry-note",
      path: "Folder/note.md",
      revision: 1,
      blobId: committed[0]?.blobId,
      hash: currentHash,
      deleted: false,
      updatedAt: expect.any(Number),
      localMtime: null,
      localSize: encodeUtf8("current body").byteLength,
    });
  });

  it("drains pending mutations across multiple batches", async ({ store }) => {
    const mutationCount = 125;
    for (let index = 0; index < mutationCount; index += 1) {
      await queueMutation(store, {
        mutationId: `mutation-delete-${index}`,
        entryId: `entry-delete-${index}`,
        op: "delete",
        baseRevision: 1,
        blobId: null,
        hash: null,
        createdAt: index,
        path: `Folder/deleted-${index}.md`,
      });
    }

    const committed: Array<CommitMutationPayload> = [];
    const batchRequests: CommitMutationPayload[][] = [];
    const session = createPushSession(
      async () => {
        throw new Error("push service should commit prepared mutations in batches");
      },
      async (mutations) => {
        batchRequests.push(mutations);
        const results = mutations.map((mutation) => {
          committed.push(mutation);
          return {
            status: "accepted" as const,
            mutationId: mutation.mutationId,
            cursor: committed.length,
            entryId: mutation.entryId,
            revision: mutation.baseRevision + 1,
          };
        });
        return { cursor: committed.length, results };
      },
    );
    const service = createPushService(store);

    const result = await service.pushPendingMutations(session);

    expect(result).toEqual(pushResult({ cursor: 125, mutationsPushed: 125, filesDeleted: 125 }));
    expect(batchRequests.every((batch) => batch.length > 0 && batch.length <= 100)).toBe(true);
    expect(batchRequests.some((batch) => batch.length > 1)).toBe(true);
    expect(committed).toHaveLength(125);
    expect(committed[0]?.entryId).toBe("entry-delete-0");
    expect(committed[committed.length - 1]?.entryId).toBe("entry-delete-124");
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(125);
  });
});
