import { describe, expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createDeferred } from "../../test-support/clock/deferred";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { queueMutation } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncAutoLoop } from "../../scheduler/loop";
import { SyncPushService } from "../push-service";
import { createRealtimeClient } from "../../scheduler/__tests__/helpers";
import { createPushSession, createToken, ignoreProgress, TEST_VAULT_KEY } from "./helpers";

async function fixture(count: number) {
  const store = createTestSyncStore();
  const body = encodeUtf8("body");
  const hash = await hashBytes(body);
  for (let index = 0; index < count; index++) {
    await queueMutation(store, {
      mutationId: `mutation-${index}`,
      entryId: `entry-${index}`,
      blobId: `blob-${index}`,
      hash,
      createdAt: index,
      path: `file-${index}.md`,
    });
  }
  let cursor = 0;
  const session = createPushSession(async (mutation) => ({
    cursor: ++cursor, entryId: mutation.entryId, revision: mutation.baseRevision + 1,
  }));
  const deps = {
    contentRuntime: createTestContentRuntime(),
    getSyncToken: async () => createToken(),
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    fileReader: { async readBytes() { return body; } },
  };
  return { store, session, deps };
}

describe("continuous push", () => {
  it("finishes priority entries before regular work and preserves large cursors across Wasm", async () => {
    const { store, deps, session } = await fixture(3);
    const end = Number.MAX_SAFE_INTEGER;
    await store.setCursor(end - 3);
    let cursor = end - 3;
    const batches: string[][] = [];
    session.commitMutations = async mutations => {
      batches.push(mutations.map(m => m.entryId));
      const results = mutations.map(m => ({
        status: "accepted" as const, mutationId: m.mutationId, entryId: m.entryId,
        revision: m.baseRevision + 1, cursor: ++cursor,
      }));
      return { cursor, results: results.reverse() };
    };
    const service = new SyncPushService({ ...deps, prepareConcurrency: 1, blobClient: { uploadBlob: async () => {} } });
    try {
      const result = await service.pushPendingMutations(session, ignoreProgress, () => false, {
        priorityEntryIds: ["entry-2", "entry-1", "entry-2"],
      });
      expect(batches.flat()).toEqual(["entry-2", "entry-1", "entry-0"]);
      expect(batches[batches.length - 1]).toEqual(["entry-0"]);
      expect(result).toMatchObject({ cursor: end, mutationsPushed: 3, shouldPullAfterPush: false, hasMore: false });
      expect(await store.getCursor()).toBe(end);
    } finally {
      await deps.contentRuntime.dispose();
      await store.close();
    }
  });

  it.each(["pull", "stop"] as const)(
    "joins started work before %s and preserves the remaining queue",
    async (action) => {
      const { store, session, deps } = await fixture(125);
      const uploads = createDeferred();
      let started = 0;
      let completed = 0;
      let pulled = false;
      const service = new SyncPushService({
        ...deps,
        blobClient: {
          async uploadBlob() {
            started++;
            await uploads.promise;
          },
        },
        onFileSyncCompleted() { completed++; },
      });
      const loop = new SyncAutoLoop({
        ...deps,
        getApiBaseUrl: () => "http://127.0.0.1:8787",
        realtimeClient: createRealtimeClient(undefined, (next) => {
          next.commitMutations = session.commitMutations;
        }),
        pushPendingMutations: (next, shouldYield) =>
          service.pushPendingMutations(next, ignoreProgress, shouldYield),
        async pullOnce() {
          expect(started).toBe(12);
          expect(completed).toBe(12);
          expect(await store.getCursor()).toBe(12);
          expect(await store.listDirtyEntries()).toHaveLength(113);
          pulled = true;
        },
      });
      await loop.start();
      loop.notifyLocalChange();
      loop.flushDebouncedPush();
      const drain = loop.waitForInFlightDrain();
      try {
        await vi.waitFor(() => expect(started).toBe(12));
        if (action === "pull") loop.requestPull();
        else loop.stop();
        expect(pulled).toBe(false);
        uploads.resolve();
        await drain;
        expect(pulled).toBe(action === "pull");
        expect(completed).toBe(action === "pull" ? 125 : 12);
        expect(await store.listDirtyEntries()).toHaveLength(action === "pull" ? 0 : 113);
      } finally {
        uploads.resolve();
        loop.stop();
        await drain;
        await store.close();
      }
    },
  );
});
