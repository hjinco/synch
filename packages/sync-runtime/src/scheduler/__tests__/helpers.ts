import { vi } from "vitest";
import type { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { testSession } from "../../test-support/remote/realtime-session";
import { it as storeTest } from "../../test-support/memory/store-test";
import { createToken, TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import type {
  CommitMutationPayload,
  SyncRealtimeCallbacks,
  SyncRealtimeSession,
} from "../../realtime-contracts";
import type { SyncAutoLoopDeps } from "../contracts";
import { SyncAutoLoop } from "./loop";
import { syncStateCoordinator } from "../../state/coordination";
import type { SyncStore } from "../../store/ports";
import { bindScan, type ScanDeps } from "../../host/local";
import { bindPull } from "../../host/downloads";
import { bindPush, type PushDeps } from "../../host/uploads";
import { isolatedHost } from "../../test-support/operations";
import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { createVaultAdapter } from "../../test-support/memory/recording-vault";

export type LoopOptions = Partial<SyncAutoLoopDeps> & {
  scanner?: ScanDeps["scanner"];
  pushDeps?: PushDeps;
  onPull?: (session: SyncRealtimeSession) => Promise<unknown>;
  onPush?: (session: SyncRealtimeSession) => Promise<unknown>;
};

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
  const ops = (): SyncAutoLoop["schedule"] => loop.schedule;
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
  const push = pushDeps && bindPush(ops, pushDeps);
  const loop = new SyncAutoLoop({
    getSyncStore: () => store,
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    realtimeClient: createRealtimeClient(),
    runtime: {
      ...isolatedHost,
      selection: pull.selection,
      prepareScan: scanner ? bindScan({ ...shared, scanner, shouldSyncPath: () => true }) : isolatedHost.prepareScan,
      preparePull: (session, report) => pull.preparePull({
        async listEntryStates(request) {
          await onPull?.(session);
          return session.listEntryStates(request);
        },
      }, report),
      preparePush: push?.preparePush ?? ((session, report) => bindPush(ops, {
        ...shared, fileReader: vault,
        getSyncToken: async () => { await onPush?.(session); return createToken(); },
        blobClient: { async uploadBlob() { throw new Error("Unexpected upload"); } },
      }).preparePush(session, report)),
    },
    ...overrides,
  });
  if (store) loop.schedule.setStore(store, syncStateCoordinator(store));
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
