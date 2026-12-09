import { vi } from "vitest";
import { markEntryDirty } from "../../test-support/entries";
import type { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { testSession } from "../../test-support/remote/realtime-session";
import { it as storeTest } from "../../test-support/memory/store-test";
import { createToken, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import type {
  CommitMutationPayload,
  SyncRealtimeCallbacks,
  SyncRealtimeSession,
} from "../../realtime-contracts";
import { SyncAutoLoop, type LoopHooks } from "./loop";
import type { SyncStore } from "../../store/ports";
import { bindScan, type ScanDeps } from "../../host/local";
import { bindPull } from "../../host/downloads";
import { bindPush, type PushDeps } from "../../host/uploads";
import { isolatedHost } from "../../test-support/operations";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createVaultAdapter } from "../../test-support/memory/recording-vault";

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

export type LoopOptions = Partial<LoopHooks> & {
  scanner?: ScanDeps["scanner"];
  pushDeps?: PushDeps;
  onPull?: (session: SyncRealtimeSession) => Promise<unknown>;
  onPush?: (session: SyncRealtimeSession) => Promise<unknown>;
};

export function createRealtimeClient(
  onOpen?: (callbacks: SyncRealtimeCallbacks) => void,
  onSession?: (session: SyncRealtimeSession) => void,
  serverCursor = 0,
): LoopHooks["realtimeClient"] {
  return {
    async openSession(_apiBaseUrl, _token, _lastKnownCursor, callbacks) {
      onOpen?.(callbacks);
      const session: SyncRealtimeSession = testSession({
        serverCursor,
        async listEntryStates(request) {
          return { targetCursor: Math.max(serverCursor, request.sinceCursor), totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
        },
        async commitMutation(_mutation: CommitMutationPayload) {
          return { cursor: 1, entryId: "entry-1", revision: 1 };
        },
        async commitMutations(mutations) {
          return {
            cursor: mutations.length,
            results: mutations.map((mutation, index) => ({
              status: "accepted" as const,
              mutationId: mutation.mutationId,
              cursor: index + 1,
              entryId: mutation.entryId,
              revision: mutation.baseRevision + 1,
            })),
          };
        },
      });
      onSession?.(session);
      return session;
    },
  };
}

export function createAutoLoop(
  store: SyncStore | null,
  options: LoopOptions = {},
) {
  const { onPull, onPush, pushDeps, scanner, ...overrides } = options;
  const vault = createVaultAdapter();
  const shared = {
    getSyncStore: () => store,
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime: createTestContentRuntime(),
  };
  const pull = bindPull({
    ...shared, vaultAdapter: vault, getSyncToken: async () => createToken(),
    blobClient: { async downloadBlob() { throw new Error("Unexpected download"); } },
  });
  const push = pushDeps && bindPush(pushDeps);
  const loop = new SyncAutoLoop({
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    realtimeClient: createRealtimeClient(),
    ...overrides,
  }, {
    ...isolatedHost,
    selection: pull.selection,
    prepareScan: scanner ? bindScan({ ...shared, scanner, shouldSyncPath: () => true }) : isolatedHost.prepareScan,
    preparePull: (session, report) => pull.preparePull({
      async listEntryStates(request) {
        await onPull?.(session);
        return session.listEntryStates(request);
      },
    }, report),
    preparePush: push ?? ((session, report) => bindPush({
      ...shared, fileReader: vault,
      getSyncToken: async () => { await onPush?.(session); return createToken(); },
      blobClient: { async uploadBlob() { throw new Error("Unexpected upload"); } },
    })(session, report)),
  });
  if (store) loop.schedule.setStore(store);
  return loop;
}

export { createToken };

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
  onFinish: (loop: SyncAutoLoop) => void,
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
    const loops: SyncAutoLoop[] = [];
    try {
      await use(autoSyncFixture(store, (loop) => loops.push(loop)));
    } finally {
      for (const loop of loops) loop.stop();
    }
  },
});
