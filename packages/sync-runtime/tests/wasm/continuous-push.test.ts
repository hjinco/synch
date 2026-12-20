import { describe, expect, it, vi } from "bun:test";
import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { createTestSyncStore } from "../support/memory/in-memory-sync-store";
import { queueMutation } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import { SyncRealtimeError } from "../../src/transport/realtime/contracts";
import { SyncBlobUploadError } from "../../src/transport/transfer/blob-client";
import { createAutoLoop, createRealtimeClient, pushNow } from "../support/scheduler";
import { createPushSession, createToken, TEST_VAULT_KEY } from "../support/scenarios/operations";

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
    cursor: ++cursor,
    entryId: mutation.entryId,
    revision: mutation.baseRevision + 1,
  }));
  const deps = {
    contentRuntime: createTestContentRuntime(),
    getSyncToken: async () => createToken(),
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    fileReader: {
      async readBytes() {
        return body;
      },
    },
  };
  return { store, session, deps };
}

describe("continuous push", () => {
  it("checks the socket again after reporting progress and before authorizing an upload", async () => {
    const { store, deps } = await fixture(1);
    const authorize = vi.fn(deps.getSyncToken);
    const uploadBlob = vi.fn();
    const onError = vi.fn();
    let close: () => void;
    const loop = await createAutoLoop(store, {
      onError,
      realtimeClient: createRealtimeClient((callbacks) => {
        close = () => callbacks.onClose({ code: 4409, reason: "replaced" });
      }),
      setSyncProgress: (progress) => {
        if (progress?.direction === "push") close();
      },
      pushDeps: { ...deps, getSyncToken: authorize, blobClient: { uploadBlob } },
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: "local_vault_replaced" }),
      );
      expect(authorize).not.toHaveBeenCalled();
      expect(uploadBlob).not.toHaveBeenCalled();
      expect(await store.listDirtyEntries()).toHaveLength(1);
    } finally {
      await loop.dispose();
      await deps.contentRuntime.dispose();
      await store.close();
    }
  });

  it.each([
    [4406, "", "update_required"],
    [1013, "sync paused for vault repair", "sync_paused"],
    [4409, "replacement", "local_vault_replaced"],
    [1013, "shared sync paused", "sharing_suspended"],
  ] as const)(
    "reports %s once and keeps the edit when the socket closes between PUT attempts",
    async (code, reason, expected) => {
      const { store, deps } = await fixture(1);
      const pending = await store.listDirtyEntries();
      const commit = vi.fn();
      let close: () => void;
      const retryError = vi.fn();
      const onError = vi.fn();
      const loop = await createAutoLoop(store, {
        onError,
        realtimeClient: createRealtimeClient(
          (callbacks) => {
            close = () => {
              if (expected === "sync_paused")
                callbacks.onError(new SyncRealtimeError(expected, "repair"));
              callbacks.onClose({ code, reason });
            };
          },
          (session) => {
            session.commitMutations = commit;
          },
        ),
        pushDeps: {
          ...deps,
          blobClient: {
            async uploadBlob(_vault, _id, _bytes, beforeRequest) {
              beforeRequest!();
              close();
              try {
                beforeRequest!();
              } catch (error) {
                retryError(error);
                throw error;
              }
            },
          },
        },
      });
      try {
        await loop.startAutoSync();
        await pushNow(loop);
        expect(retryError).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ code: expected }),
        );
        expect(onError).toHaveBeenCalledExactlyOnceWith(retryError.mock.calls[0]![0]);
        expect(commit).not.toHaveBeenCalled();
        expect(await store.listDirtyEntries()).toEqual(pending);
        expect(await store.getCursor()).toBe(0);
      } finally {
        await loop.dispose();
        await deps.contentRuntime.dispose();
        await store.close();
      }
    },
  );

  it("does not repeat a rejected commit error after a different socket close", async () => {
    const { store, deps } = await fixture(1);
    const first = new Error("session failed");
    const onError = vi.fn();
    let interrupt: () => void;
    const loop = await createAutoLoop(store, {
      onError,
      realtimeClient: createRealtimeClient(
        (callbacks) => {
          interrupt = () => {
            callbacks.onError(first);
            callbacks.onClose({ code: 4409, reason: "replacement" });
          };
        },
        (session) => {
          session.commitMutations = () => {
            interrupt();
            return new Promise<never>(() => {});
          };
        },
      ),
      pushDeps: { ...deps, blobClient: { async uploadBlob() {} } },
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(onError.mock.calls.map(([error]) => error)).toEqual([
        first,
        expect.objectContaining({ code: "local_vault_replaced" }),
      ]);
      expect(await store.listDirtyEntries()).toHaveLength(1);
    } finally {
      await loop.dispose();
      await deps.contentRuntime.dispose();
      await store.close();
    }
  });

  it("preserves large cursors across Wasm when acknowledgements arrive out of order", async () => {
    const { store, deps, session } = await fixture(3);
    const end = Number.MAX_SAFE_INTEGER;
    await store.setCursor(end - 3);
    let cursor = end - 3;
    const completed = vi.fn();
    const batches: string[][] = [];
    session.commitMutations = async (mutations) => {
      batches.push(mutations.map((m) => m.entryId));
      const results = mutations.map((m) => ({
        status: "accepted" as const,
        mutationId: m.mutationId,
        entryId: m.entryId,
        revision: m.baseRevision + 1,
        cursor: ++cursor,
      }));
      return { cursor, results: results.reverse() };
    };
    const errors: unknown[] = [];
    const loop = await createAutoLoop(store, {
      realtimeClient: createRealtimeClient(
        undefined,
        (next) => {
          next.commitMutations = session.commitMutations;
        },
        end - 3,
      ),
      pushDeps: {
        ...deps,
        onFileSyncCompleted: completed,
        prepareConcurrency: 1,
        blobClient: { uploadBlob: async () => {} },
      },
      onError: (error) => {
        errors.push(error);
      },
    });
    try {
      await loop.startAutoSync();
      await pushNow(loop);
      expect(errors).toEqual([]);
      expect(batches.some((batch) => batch.length > 1)).toBe(true);
      expect(batches.flat().sort()).toEqual(["entry-0", "entry-1", "entry-2"]);
      expect(completed).toHaveBeenCalledTimes(3);
      for (let i = 0; i < 3; i++) {
        expect(completed).toHaveBeenCalledWith({
          operation: "upsert",
          path: `file-${i}.md`,
          revision: 1,
        });
      }
      expect(await store.listDirtyEntries()).toEqual([]);
      expect(await store.getCursor()).toBe(end);
    } finally {
      loop.stopAutoSync();
      await deps.contentRuntime.dispose();
      await store.close();
    }
  });

  it.each([0, 1])(
    "maps HTTP 413 to the quota callback with %i bytes left in the last JS usage report",
    async (remaining) => {
      const { store, deps } = await fixture(1);
      const onTerminalStop = vi.fn();
      const loop = await createAutoLoop(store, {
        realtimeClient: createRealtimeClient(undefined, (session) => {
          session.storageLimitBytes = 100;
          session.storageUsedBytes = 100 - remaining;
        }),
        pushDeps: {
          ...deps,
          blobClient: {
            async uploadBlob() {
              throw new SyncBlobUploadError(413, "quota_exceeded", "quota exceeded");
            },
          },
        },
        onTerminalStop,
      });
      try {
        await loop.startAutoSync();
        expect(await loop.syncNow()).toBe(false);
        expect(onTerminalStop).toHaveBeenCalledExactlyOnceWith({ type: "storage_quota_exceeded" });
      } finally {
        await loop.dispose();
        await deps.contentRuntime.dispose();
        await store.close();
      }
    },
  );
});
