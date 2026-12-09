import type { SyncRuntime } from "../../bindings.js";
import { vi } from "vitest";
import { markEntryDirty } from "../../test-support/entries";
import type { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { it as storeTest } from "../../test-support/memory/store-test";
import type { SyncRealtimeCallbacks } from "../../test-support/remote/session-contracts";
import type { SyncRealtimeSession } from "../../test-support/remote/session-contracts";
import type { SyncStore } from "../../store/ports";
import { createAutoLoop, createRealtimeClient, type LoopOptions } from "../../test-support/scheduler";

export { createAutoLoop, createRealtimeClient, type LoopOptions };
export { createToken } from "../../test-support/fixtures/sync";

export async function seedSizeBlockedMutation(store: ReturnType<typeof createTestSyncStore>, encryptedBytes = 200) {
  await markEntryDirty(store, {
    entryId: "entry-blocked",
    mutationId: "mutation-blocked",
    op: "upsert",
    status: "blocked",
    blockedReason: "file_too_large",
    blockedEncryptedSizeBytes: encryptedBytes,
    blockedMaxFileSizeBytes: 100,
    baseRevision: 0,
    blobId: "blob-blocked",
    hash: "hash-blocked",
    encryptedMetadata: "encrypted-metadata",
    createdAt: 1,
  });
}

export function beforeBlockedRead(store: SyncStore, before: () => Promise<void>) {
  const read = store.readEntries.bind(store);
  vi.spyOn(store, "readEntries").mockImplementation(async lookups => {
    if (lookups.some(q => typeof q === "object" && "blocked" in q && q.blocked === "file_too_large")) {
      await before();
    }
    return read(lookups);
  });
}

export function observeSessions(prepare?: (session: SyncRealtimeSession, index: number) => void) {
  const callbacks: SyncRealtimeCallbacks[] = [];
  const sessions: SyncRealtimeSession[] = [];
  const closed = vi.fn();
  const realtimeClient = createRealtimeClient(
    (next) => callbacks.push(next),
    (session) => {
      session.close = vi.fn(() => closed(session));
      prepare?.(session, sessions.length);
      sessions.push(session);
    },
  );
  return { realtimeClient, sessions, callbacks, closed };
}

function autoSyncFixture(
  store: ReturnType<typeof createTestSyncStore>,
  onFinish: (loop: SyncRuntime) => void,
) {
  const connection = observeSessions();
  const onPull = vi.fn(async () => {});
  const onPush = vi.fn(async () => {});
  return {
    ...connection,
    onPull,
    onPush,
    create(options: LoopOptions = {}) {
      const loop = createAutoLoop(store, {
        realtimeClient: connection.realtimeClient,
        onPull,
        onPush,
        ...options,
      });
      onFinish(loop);
      return loop;
    },
  };
}
export const it = storeTest.extend<{ sync: ReturnType<typeof autoSyncFixture> }>({
  sync: async ({ store }, use) => {
    const loops: SyncRuntime[] = [];
    try {
      await use(autoSyncFixture(store, (loop) => loops.push(loop)));
    } finally {
      for (const loop of loops) loop.stopAutoSync();
    }
  },
});
