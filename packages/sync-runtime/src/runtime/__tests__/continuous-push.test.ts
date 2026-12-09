import { describe, expect, it, vi } from "vitest";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { useTestTimers } from "../../test-support/clock/timers";
import { createDeferred } from "../../test-support/clock/deferred";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { queueMutation } from "../../test-support/fixtures/sync";
import { encodeUtf8, hashBytes } from "../../content/content";
import { SyncBlobUploadError } from "../../remote/transfer/blob-client";
import { createAutoLoop, createRealtimeClient, pushNow } from "../../test-support/scheduler";
import { createPushSession, createToken, TEST_VAULT_KEY } from "./helpers";
import { replaceDirtyEntry } from "../../test-support/entries";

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
  it("preserves large cursors across Wasm when acknowledgements arrive out of order", async () => {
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
    const errors: unknown[] = [];
    const loop = createAutoLoop(store, {
      realtimeClient: createRealtimeClient(undefined, next => { next.commitMutations = session.commitMutations; }, end - 3),
      pushDeps: { ...deps, prepareConcurrency: 1, blobClient: { uploadBlob: async () => {} } },
      onError: error => { errors.push(error); },
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(errors).toEqual([]);
      expect(batches.some(batch => batch.length > 1)).toBe(true);
      expect(batches.flat().sort()).toEqual(["entry-0", "entry-1", "entry-2"]);
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(await store.getCursor()).toBe(end);
    } finally {
      loop.stopAutoSync();
      await deps.contentRuntime.dispose();
      await store.close();
    }
  });

  it("targets stale entries and preserves backoff when a newer edit has the same base", async () => {
    useTestTimers();
    const { store, deps } = await fixture(1);
    const onRetryScheduled = vi.fn();
    const requests: (string[] | undefined)[] = [];
    const realtimeClient = createRealtimeClient(undefined, session => {
      const list = session.listEntryStates.bind(session);
      session.listEntryStates = request => {
        requests.push(request.entryIds);
        return list(request);
      };
      session.commitMutations = async mutations => ({
        cursor: 0,
        results: mutations.map(({ mutationId, entryId, baseRevision }) => ({
          status: "rejected" as const, code: "stale_revision", message: "stale",
          mutationId, entryId, expectedBaseRevision: baseRevision + 1, receivedBaseRevision: baseRevision,
        })),
      });
    });
    const loop = createAutoLoop(store, {
      realtimeClient, onRetryScheduled,
      pushDeps: { ...deps, blobClient: { async uploadBlob() {} } },
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(requests).toEqual([undefined, ["entry-0"]]);
      expect(onRetryScheduled).toHaveBeenLastCalledWith({ attempt: 1, delayMs: 1_000 });
      const pending = await store.getDirtyEntryMutation("entry-0");
      if (!pending) throw new Error("Missing pending edit");
      await replaceDirtyEntry(store, { ...pending, mutationId: "newer-edit" });
      await vi.advanceTimersByTimeAsync(1_000);
      await loop.flushDebouncedPushAndWaitForInFlight();
      expect(onRetryScheduled).toHaveBeenLastCalledWith({ attempt: 2, delayMs: 2_000 });
      expect(await store.getDirtyEntryMutation("entry-0")).toMatchObject({
        mutationId: "newer-edit", baseRevision: pending.baseRevision,
      });
    } finally {
      loop.stopAutoSync();
      await store.close();
    }
  });

  it.each([0, 1])("keeps uploads pending on quota rejection with %i advertised bytes left", async remaining => {
    const { store, deps } = await fixture(2);
    const onTerminalStop = vi.fn();
    const uploadBlob = vi.fn(async () => {
      throw new SyncBlobUploadError(413, "quota_exceeded", "quota exceeded");
    });
    const loop = createAutoLoop(store, {
      realtimeClient: createRealtimeClient(undefined, session => {
        session.storageLimitBytes = 100;
        session.storageUsedBytes = 100 - remaining;
      }),
      pushDeps: { ...deps, blobClient: { uploadBlob } },
      onTerminalStop,
    });
    try {
      await loop.startAutoSync();
      expect(await loop.syncNow()).toBe(false);
      loop.notifyLocalChange();
      expect(loop.hasInFlightSyncWork()).toBe(false);
      expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "storage_quota_exceeded" });
      expect(uploadBlob).toHaveBeenCalledTimes(2);
      const pending = await store.listDirtyEntries();
      expect(pending.map(m => m.entryId)).toEqual(["entry-0", "entry-1"]);
      expect(pending.every(m => !m.blockedReason)).toBe(true);
    } finally {
      loop.stopAutoSync();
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
      const pushDeps = {
        ...deps,
        blobClient: {
          async uploadBlob() {
            started++;
            await uploads.promise;
          },
        },
        onFileSyncCompleted() { completed++; },
      };
      const loop = createAutoLoop(store, {
        ...deps,
        getApiBaseUrl: () => "http://127.0.0.1:8787",
        realtimeClient: createRealtimeClient(undefined, (next) => {
          next.commitMutations = session.commitMutations;
        }),
        pushDeps,
        async onPull() {
          expect(started).toBe(12);
          expect(completed).toBe(12);
          expect(await store.getCursor()).toBe(12);
          expect(await store.listDirtyEntries()).toHaveLength(113);
          pulled = true;
        },
      });
      await loop.startAutoSync();
      loop.notifyLocalChange();
      const drain = loop.flushDebouncedPushAndWaitForInFlight();
      try {
        // Twelve files can be prepared, but only eight HTTP requests start initially.
        await vi.waitFor(() => expect(started).toBe(8));
        if (action === "pull") loop.advanceCursor();
        else loop.stopAutoSync();
        expect(pulled).toBe(false);
        uploads.resolve();
        await drain;
        expect(pulled).toBe(action === "pull");
        // Stopping closes the socket before the staged uploads can be committed.
        expect(completed).toBe(action === "pull" ? 125 : 0);
        expect(await store.listDirtyEntries()).toHaveLength(action === "pull" ? 0 : 125);
        expect(await store.getCursor()).toBe(action === "pull" ? 125 : 0);
      } finally {
        uploads.resolve();
        loop.stopAutoSync();
        await drain;
        await store.close();
      }
    },
  );
});
