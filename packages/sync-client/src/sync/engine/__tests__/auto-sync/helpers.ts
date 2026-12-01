import { afterEach, vi } from "vitest";
import type { createTestSyncStore } from "../../../../test-support/in-memory-sync-store";
import { testSession } from "../../../../test-support/realtime-session";
import { it as storeTest } from "../../../../test-support/store-test";
import { createToken } from "../../../../test-support/sync-fixtures";
import type {
  CommitMutationPayload,
  SyncRealtimeCallbacks,
  SyncRealtimeSession,
} from "../../../remote/realtime-client";
import { SyncAutoLoop, type SyncAutoLoopDeps } from "../../auto-sync";
import type { PushPendingMutationsResult } from "../../push-service";

afterEach(() => {
  vi.useRealTimers();
});

export function createPushResult(
  overrides: Partial<PushPendingMutationsResult> = {},
): PushPendingMutationsResult {
  return {
    cursor: 1,
    mutationsPushed: 1,
    mutationsRequeued: 0,
    filesCreatedOrUpdated: 1,
    filesDeleted: 0,
    conflictsCreated: 0,
    shouldPullAfterPush: false,
    hasMore: false,
    ...overrides,
  };
}

export function createFailingRealtimeClient(): SyncAutoLoopDeps["realtimeClient"] {
  return {
    async openSession() {
      throw new Error("offline");
    },
  };
}

export function createRealtimeClient(
  onOpen?: (callbacks: SyncRealtimeCallbacks) => void,
  onSession?: (session: SyncRealtimeSession) => void,
  serverCursor = 0,
): SyncAutoLoopDeps["realtimeClient"] {
  return {
    async openSession(_apiBaseUrl, _token, _lastKnownCursor, callbacks) {
      onOpen?.(callbacks);
      const session: SyncRealtimeSession = testSession({
        serverCursor,
        async listEntryStates() {
          return { targetCursor: 0, totalEntries: 0, hasMore: false, nextAfter: null, entries: [] };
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
  store: ReturnType<SyncAutoLoopDeps["getSyncStore"]>,
  options: Partial<SyncAutoLoopDeps> = {},
) {
  return new SyncAutoLoop({
    getSyncStore: () => store,
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    pullOnce: vi.fn(async () => {}),
    pushPendingMutations: vi.fn(async () => createPushResult()),
    realtimeClient: createRealtimeClient(),
    ...options,
  });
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
  const pullOnce = vi.fn(async () => {});
  const pushPendingMutations = vi.fn(async () => createPushResult());
  return {
    ...connection,
    pullOnce,
    pushPendingMutations,
    create(options: Partial<SyncAutoLoopDeps> = {}) {
      const loop = createAutoLoop(store, {
        realtimeClient: connection.realtimeClient,
        pullOnce,
        pushPendingMutations,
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
