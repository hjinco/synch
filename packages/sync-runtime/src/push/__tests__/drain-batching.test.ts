import { describe, expect, vi } from "vitest";
import { createDeferred } from "../../test-support/clock/deferred";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it } from "../../test-support/memory/store-test";
import { queueMutation } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import type { CommitMutationPayload } from "../../remote/realtime/protocol";
import { createPushService, createPushSession, staleRevision } from "./helpers";

describe("SyncPushService drain: batching", () => {
  it("keeps the entire batch pending after ambiguous replies and accepts a reordered replay", async ({ store }) => {
    for (const [createdAt, id] of ["first", "second"].entries()) {
      await queueMutation(store, {
        entryId: id, mutationId: id, path: id + ".md", op: "delete", baseRevision: createdAt + 1,
        blobId: null, hash: null, createdAt,
      });
    }
    const before = await store.listDirtyEntries();
    const completed = vi.fn();
    const service = createPushService(store, { onFileSyncCompleted: completed });
    const invalid = [
      ["duplicate", "Duplicate push commit result"],
      ["wrongOwner", "Push commit result belongs to another entry"],
      ["missing", "Commit batch did not include"],
      ["extra", "Unexpected push commit result"],
      ["unsafeCursor", "Invalid accepted push cursor"],
    ] as const;
    const session = (reply: typeof invalid[number][0] | "replay") => createPushSession(
      async () => { throw new Error("Expected a batch"); },
      async mutations => {
        const results = mutations.map(({ mutationId, entryId, baseRevision }, i) => ({
          status: "accepted" as const, mutationId, entryId, revision: baseRevision + 1, cursor: i + 1,
        }));
        if (reply === "duplicate") results.push(results[0]);
        if (reply === "wrongOwner") results[1].entryId = results[0].entryId;
        if (reply === "missing") results.pop();
        if (reply === "extra") results.push({ ...results[0], mutationId: "unrequested" });
        if (reply === "unsafeCursor") results[1].cursor = Number.MAX_SAFE_INTEGER + 1;
        return { cursor: 2, results: results.reverse() };
      },
    );
    for (const [reply, message] of invalid) {
      await expect(service.pushPendingMutations(session(reply))).rejects.toThrow(message);
      expect(await store.listDirtyEntries()).toEqual(before);
      expect(await store.getCursor()).toBe(0);
      expect(completed).not.toHaveBeenCalled();
    }
    await expect(service.pushPendingMutations(session("replay"))).resolves.toMatchObject({
      cursor: 2, mutationsPushed: 2, filesDeleted: 2,
    });
    expect(await store.listDirtyEntries()).toEqual([]);
    expect(await store.getCursor()).toBe(2);
    expect(completed).toHaveBeenCalledTimes(2);
  });

  it("drains more than 1000 mutations and reports all completed work", async ({ store }) => {
    const mutationCount = 1_001;
    const body = new TextEncoder().encode("body");
    const hash = await hashBytes(body);
    for (let index = 0; index < mutationCount; index += 1) {
      await queueMutation(store, {
        mutationId: `mutation-upsert-${index}`,
        entryId: `entry-upsert-${index}`,
        blobId: `blob-upsert-${index}`,
        hash,
        createdAt: index,
        path: `Folder/file-${index}.md`,
      });
    }

    const progressUpdates: Array<{ completedEntries: number; totalEntries: number }> = [];
    const session = createPushSession(async (mutation) => ({
      cursor: Number(mutation.mutationId.replace("mutation-upsert-", "")) + 1,
      entryId: mutation.entryId,
      revision: mutation.baseRevision + 1,
    }));
    const service = createPushService(store, {
      fileReader: {
        async readBytes() {
          return body;
        },
      },
      blobClient: { async uploadBlob() {} },
      onProgress: async (progress) => {
        progressUpdates.push(progress);
      },
    });

    const result = await service.pushPendingMutations(session);

    expect(result.mutationsPushed).toBe(mutationCount);
    expect(result.hasMore).toBe(false);
    expect(progressUpdates[0]).toEqual({
      direction: "push", totalKnown: false,
      completedEntries: 0,
      totalEntries: 0,
    });
    expect(progressUpdates[progressUpdates.length - 1]).toEqual({
      direction: "push", totalKnown: true,
      completedEntries: result.mutationsPushed,
      totalEntries: result.mutationsPushed,
    });
  });

  it("applies ready files before a slow upload while bounding upload concurrency", async ({ store }) => {
    const bodies = ["first body", "second body", "third body"];
    for (let index = 0; index < bodies.length; index += 1) {
      const hash = await hashBytes(encodeUtf8(bodies[index]));
      await queueMutation(store, {
        mutationId: `mutation-${index}`,
        entryId: `entry-${index}`,
        blobId: `blob-${index}`,
        hash,
        createdAt: index,
        path: `Folder/file-${index}.md`,
      });
    }

    const committed: Array<CommitMutationPayload> = [];
    const uploadStarts: string[] = [];
    const uploadDeferreds = new Map<string, Deferred<void>>();
    let activeUploads = 0;
    let maxActiveUploads = 0;
    const firstCommit = createDeferred<void>();
    const session = createPushSession(async (mutation) => {
      committed.push(mutation);
      if (committed.length === 1) await firstCommit.promise;
      return { cursor: committed.length, entryId: mutation.entryId, revision: mutation.baseRevision + 1 };
    });
    const service = createPushService(store, {
      prepareConcurrency: 2,
      fileReader: {
        async readBytes(path) {
          const match = /^Folder\/file-(\d+)\.md$/.exec(path);
          if (!match) {
            throw new Error(`unexpected read for ${path}`);
          }

          return new TextEncoder().encode(bodies[Number(match[1])]);
        },
      },
      blobClient: {
        async uploadBlob(_vaultId, blobId) {
          uploadStarts.push(blobId);
          const deferred = createDeferred<void>();
          uploadDeferreds.set(blobId, deferred);
          activeUploads += 1;
          maxActiveUploads = Math.max(maxActiveUploads, activeUploads);
          try {
            await deferred.promise;
          } finally {
            activeUploads -= 1;
          }
        },
      },
    });

    const pushPromise = service.pushPendingMutations(session);
    await waitFor(() => uploadStarts.length === 2);
    expect(uploadStarts).toHaveLength(2);
    expect(new Set(uploadStarts)).toEqual(new Set(["blob-0", "blob-1"]));
    expect(maxActiveUploads).toBe(2);

    uploadDeferreds.get("blob-1")?.resolve();
    await waitFor(() => uploadStarts.length === 3);
    await waitFor(() => committed.length === 1);
    expect(committed[0]?.blobId).toBe("blob-1");
    await waitFor(() => activeUploads === 2);

    uploadDeferreds.get("blob-2")?.resolve();
    await waitFor(() => activeUploads === 1);
    expect(committed).toHaveLength(1);
    firstCommit.resolve();
    await waitFor(() => committed.length === 2);
    uploadDeferreds.get("blob-0")?.resolve();
    await pushPromise;

    expect(committed.map((mutation) => mutation.blobId)).toEqual(["blob-1", "blob-2", "blob-0"]);
    expect(maxActiveUploads).toBe(2);
    expect(await store.listDirtyEntries()).toEqual([]);
  });

  it.each(["prepare", "commit"] as const)(
    "preserves unfinished mutations and joins uploads after a %s failure",
    async (failureStage) => {
      const store = createTestSyncStore();
      const body = encodeUtf8("body");
      const hash = await hashBytes(body);
      for (let index = 0; index < 2; index++) {
        await queueMutation(store, {
          mutationId: `mutation-${index}`,
          entryId: `entry-${index}`,
          blobId: `blob-${index}`,
          hash,
          createdAt: index,
          path: `file-${index}.md`,
        });
      }
      const slowUpload = createDeferred<void>();
      const expectedError = new Error("injected failure");
      let shouldFail = true;
      let commitStarted = false;
      let completed = false;
      let settled = false;
      let cursor = 0;
      const uploads: string[] = [];
      const session = createPushSession(async (mutation) => {
        commitStarted = true;
        if (shouldFail && failureStage === "commit") throw expectedError;
        return { cursor: ++cursor, entryId: mutation.entryId, revision: 1 };
      });
      const service = createPushService(store, {
        fileReader: {
          async readBytes() {
            return body;
          },
        },
        blobClient: {
          async uploadBlob(_vault, blobId) {
            uploads.push(blobId);
            if (blobId === "blob-1" && shouldFail) {
              await slowUpload.promise;
              if (failureStage === "prepare") throw expectedError;
            }
          },
        },
        onFileSyncCompleted: () => {
          completed = true;
        },
        onProgress: undefined,
      });
      // Attach the rejection handler before releasing either operation.
      const push = service.pushPendingMutations(session).then(
        () => { settled = true; return null; },
        (error: unknown) => { settled = true; return error; },
      );
      await waitFor(() => commitStarted);
      if (failureStage === "prepare") await waitFor(() => completed);
      expect(settled).toBe(false);
      slowUpload.resolve();
      expect(await push).toBe(expectedError);
      expect((await store.listDirtyEntries()).map(({ entryId }) => entryId)).toEqual(
        failureStage === "prepare" ? ["entry-1"] : ["entry-0", "entry-1"],
      );
      shouldFail = false;
      await service.pushPendingMutations(session);
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(uploads.filter((id) => id === "blob-0")).toHaveLength(1);
      expect(uploads.filter((id) => id === "blob-1")).toHaveLength(failureStage === "prepare" ? 2 : 1);
      await store.close();
    },
  );

  it("keeps crypto context scoped to each overlapping push call", async () => {
    const firstStore = createTestSyncStore();
    const secondStore = createTestSyncStore();
    await queueMutation(firstStore, {
      mutationId: "mutation-delete-first",
      entryId: "entry-delete-first",
      op: "delete",
      baseRevision: 1,
      blobId: null,
      hash: null,
      path: "Folder/first.md",
    });
    await queueMutation(secondStore, {
      mutationId: "mutation-delete-second",
      entryId: "entry-delete-second",
      op: "delete",
      baseRevision: 1,
      blobId: null,
      hash: null,
      path: "Folder/second.md",
    });

    let currentStore = firstStore;
    const firstCommit = createDeferred<void>();
    let firstCommitStarted = false;
    const firstSession = createPushSession(async () => {
      firstCommitStarted = true;
      await firstCommit.promise;
      throw staleRevision(0, 1);
    });
    const secondSession = createPushSession(async () => {
      throw staleRevision(0, 1);
    });
    const service = createPushService(firstStore, { getSyncStore: () => currentStore });

    const firstPush = service.pushPendingMutations(firstSession);
    await waitFor(() => firstCommitStarted);
    currentStore = secondStore;
    await expect(service.pushPendingMutations(secondSession)).resolves.toMatchObject({
      mutationsPushed: 0,
      shouldPullAfterPush: false,
      hasMore: false,
    });

    firstCommit.resolve();
    await expect(firstPush).resolves.toMatchObject({
      mutationsPushed: 0,
      shouldPullAfterPush: false,
      hasMore: false,
    });
    expect(await firstStore.listDirtyEntries()).toEqual([]);
    expect(await secondStore.listDirtyEntries()).toEqual([]);

    await firstStore.close();
    await secondStore.close();
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

async function waitFor(condition: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(condition()).toBe(true), { timeout: 2_000, interval: 5 });
}
