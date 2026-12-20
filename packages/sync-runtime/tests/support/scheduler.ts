import type { SyncEngineDeps } from "@synch/sync-runtime/testing";
import { scriptedEvents, testSession } from "./remote/realtime-session";
import { createToken, TEST_VAULT_KEY } from "./fixtures/sync";
import type { SyncRealtimeCallbacks, SyncRealtimeSession } from "./remote/session-contracts";
import type { SyncStore } from "@synch/sync-runtime/store";
import { listing, type ScanDeps } from "../../src/host/local";
import { uploadFixture, type PushDeps } from "./vault";
import { createTestContentRuntime } from "./fixtures/content-runtime";
import { createVaultAdapter } from "./memory/recording-vault";
import type { SyncRuntime } from "../wasm/bindings.js";
import {
  attachTestStore,
  testPlatform,
  testSelection,
  testSessionRuntime,
  type RuntimeHost,
  type TestVault,
} from "./platform";

export interface LoopHooks extends Partial<
  Pick<
    SyncEngineDeps,
    | "setSyncProgress"
    | "shouldDeferSyncWork"
    | "onSyncError"
    | "onLocalChangeQueued"
    | "onPresenceUpdated"
    | "onPresenceCleared"
    | "onPresenceAvailabilityChanged"
    | "onPresenceSessionReset"
    | "onRemoteVaultUnavailable"
    | "onStorageQuotaExceeded"
    | "onBlockedSyncFilesChange"
  >
> {
  getApiBaseUrl?: SyncEngineDeps["getApiBaseUrl"];
  getSyncToken?: SyncEngineDeps["getSyncToken"];
  realtimeClient: {
    openSession(
      url: string,
      token: ReturnType<typeof createToken>,
      cursor: number,
      callbacks: SyncRealtimeCallbacks,
    ): Promise<SyncRealtimeSession>;
  };
  onConnectionStateChange?: (state: "connecting" | "live" | "reconnecting") => void;
  onStorageStatusChange?: SyncEngineDeps["setStorageStatus"];
  onSyncDeferred?: () => void;
  onRetryScheduled?: (input: { attempt: number; delayMs: number }) => void;
  onError?: (error: unknown) => void;
  onTerminalStop?: SyncEngineDeps["onSyncTerminalStop"];
}

export type Pipeline = Pick<SyncEngineDeps, "contentRuntime"> &
  Partial<Pick<RuntimeHost, "rules" | "resolvePath" | "release" | "timer">> & { vault?: TestVault };

export function scheduledRuntime(deps: LoopHooks, pipeline: Pipeline) {
  const platform = testPlatform({
    onSyncError: (error) => deps.onError?.(error),
    onSyncTerminalStop: deps.onTerminalStop,
    setStorageStatus: (status) => deps.onStorageStatusChange?.(status),
    ...deps,
  });
  platform.diagnostics.record = (event) => {
    if (event.type === "connection_state_changed") deps.onConnectionStateChange?.(event.state);
    if (event.type === "work_scheduled" && event.mode === "deferred") deps.onSyncDeferred?.();
    if (event.type === "retry_scheduled")
      deps.onRetryScheduled?.({ attempt: event.attempt, delayMs: event.delayMs });
  };
  let callbacks: SyncRealtimeCallbacks | undefined;
  let cursor = 0;
  const runtime = testSessionRuntime(
    {
      ...pipeline,
    },
    platform,
    {
      async openSession(url, token, cursor) {
        const events = scriptedEvents();
        callbacks = events.callbacks;
        const peer = await deps.realtimeClient.openSession(url, token, cursor, events.callbacks);
        return { transport: (renew) => events.bind(peer.transport(renew)) };
      },
    },
  );
  return Object.assign(runtime, {
    advanceCursor() {
      if (!callbacks) throw new Error("No open test socket");
      callbacks.onCursorAdvanced(++cursor);
    },
  });
}

export async function pushNow(runtime: SyncRuntime) {
  runtime.notifyLocalChange();
  await runtime.drain();
}

export type LoopOptions = Partial<LoopHooks> & {
  poll?: boolean;
  release?: RuntimeHost["release"];
  scanner?: ScanDeps["scanner"];
  pushDeps?: PushDeps;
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
          return {
            targetCursor: Math.max(serverCursor, request.sinceCursor),
            hasMore: false,
            nextAfter: null,
            entries: [],
          };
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

export async function createAutoLoop(store: SyncStore | null, options: LoopOptions = {}) {
  const { pushDeps, scanner, release, poll, ...overrides } = options;
  const vault = createVaultAdapter();
  const shared = {
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime: createTestContentRuntime(),
  };
  const push = uploadFixture(
    pushDeps ?? {
      ...shared,
      fileReader: vault,
      getSyncToken: async () => createToken(),
      blobClient: {
        async uploadBlob() {
          throw new Error("Unexpected upload");
        },
      },
    },
  );
  const client = overrides.realtimeClient ?? createRealtimeClient();
  const loop = scheduledRuntime(
    { ...overrides, realtimeClient: client },
    {
      contentRuntime: (pushDeps ?? shared).contentRuntime,
      ...testSelection({ vaultConfigRules: { enabled: !!poll } }),
      ...(release && { release }),
      vault: {
        ...push,
        ...(scanner && listing({ ...shared, scanner })),
        async authorize(direction) {
          if (direction !== "upload") return createToken().vaultId;
          return push.authorize();
        },
      },
    },
  );
  if (store) await attachTestStore(loop, store);
  return loop;
}
