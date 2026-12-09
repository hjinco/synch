import { scriptedEvents, testSession } from "./remote/realtime-session";
import { createToken, TEST_VAULT_KEY } from "./fixtures/sync";
import type { SyncRealtimeCallbacks, SyncRealtimeSession } from "./remote/session-contracts";
import type { SyncStore } from "../store/ports";
import { scanHost, type ScanDeps } from "../host/local";
import { pullHost } from "../host/downloads";
import { pushHost, type PushDeps } from "../host/uploads";
import { createTestContentRuntime } from "./fixtures/content-runtime";
import { createVaultAdapter } from "./memory/recording-vault";
import type { SyncRuntime } from "../bindings.js";
import { testPlatform, testSelection, testSessionRuntime, type RuntimeHost } from "./platform";
import type { SyncRuntimeDeps } from "../host/platform";

export interface LoopHooks extends Partial<Pick<SyncRuntimeDeps,
  "setSyncProgress" | "shouldDeferSyncWork" | "onSyncError" | "onLocalChangeQueued" | "onPresenceUpdated" |
  "onPresenceCleared" | "onPresenceAvailabilityChanged" | "onPresenceSessionReset" |
  "onRemoteVaultUnavailable" | "onStorageQuotaExceeded" | "onBlockedSyncFilesChange">> {
  getApiBaseUrl?: SyncRuntimeDeps["getApiBaseUrl"];
  getSyncToken?: SyncRuntimeDeps["getSyncToken"];
  realtimeClient: { openSession(url: string, token: ReturnType<typeof createToken>, cursor: number, callbacks: SyncRealtimeCallbacks): Promise<SyncRealtimeSession> };
  pushDebounceMs?: number;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  syncRetryBaseDelayMs?: number;
  syncRetryMaxDelayMs?: number;
  onConnectionStateChange?: (state: "connecting" | "live" | "reconnecting") => void;
  onStorageStatusChange?: SyncRuntimeDeps["setStorageStatus"];
  onSyncDeferred?: () => void;
  onIdle?: () => void;
  onRetryScheduled?: (input: { attempt: number; delayMs: number }) => void;
  onError?: (error: unknown) => void;
  onTerminalStop?: SyncRuntimeDeps["onSyncTerminalStop"];
}

export type Pipeline = Pick<SyncRuntimeDeps, "contentRuntime"> & Partial<Pick<RuntimeHost,
  "rules" | "resolvePath" | "scan" | "pull" | "push" | "release">>;

export function scheduledRuntime(deps: LoopHooks, pipeline: Pipeline) {
  const platform = testPlatform({
    onSyncError: error => deps.onError?.(error),
    onSyncTerminalStop: deps.onTerminalStop,
    setStorageStatus: status => deps.onStorageStatusChange?.(status),
    setSyncStatus: status => { if (status === "up_to_date") deps.onIdle?.(); },
    ...deps,
  });
  platform.diagnostics.record = event => {
    if (event.type === "connection_state_changed") deps.onConnectionStateChange?.(event.state);
    if (event.type === "work_scheduled" && event.mode === "deferred") deps.onSyncDeferred?.();
    if (event.type === "retry_scheduled") deps.onRetryScheduled?.({ attempt: event.attempt, delayMs: event.delayMs });
  };
  let callbacks: SyncRealtimeCallbacks | undefined;
  let cursor = 0;
  const runtime = testSessionRuntime({
    ...pipeline,
    base: deps.reconnectDelayMs,
    max: deps.reconnectMaxDelayMs,
    debounce: deps.pushDebounceMs,
    retryBase: deps.syncRetryBaseDelayMs,
    retryMax: deps.syncRetryMaxDelayMs,
  }, platform, {
    async openSession(url, token, cursor) {
      const events = scriptedEvents();
      callbacks = events.callbacks;
      const peer = await deps.realtimeClient.openSession(url, token, cursor, events.callbacks);
      return { transport: () => events.bind(peer.transport()) };
    },
  });
  return Object.assign(runtime, {
    advanceCursor() {
      if (!callbacks) throw new Error("No open test socket");
      callbacks.onCursorAdvanced(++cursor);
    },
  });
}

export async function pushNow(runtime: SyncRuntime) {
  runtime.notifyLocalChange();
  await runtime.flushDebouncedPushAndWaitForInFlight();
}

export type LoopOptions = Partial<LoopHooks> & {
  poll?: boolean;
  release?: RuntimeHost["release"];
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
  const { onPull, onPush, pushDeps, scanner, release, poll, ...overrides } = options;
  const vault = createVaultAdapter();
  const shared = {
    getRemoteVaultKey: () => TEST_VAULT_KEY,
    contentRuntime: createTestContentRuntime(),
  };
  const pull = pullHost({
    ...shared, vaultAdapter: vault, getSyncToken: async () => createToken(),
    blobClient: { async downloadBlob() { throw new Error("Unexpected download"); } },
  });
  const push = pushHost(pushDeps ?? {
    ...shared, fileReader: vault, getSyncToken: async () => createToken(),
    blobClient: { async uploadBlob() { throw new Error("Unexpected upload"); } },
  });
  const client = overrides.realtimeClient ?? createRealtimeClient();
  let current: SyncRealtimeSession | undefined;
  const loop = scheduledRuntime({
    ...overrides,
    realtimeClient: {
      async openSession(...args) {
        const session = await client.openSession(...args);
        current = session;
        if (!onPull) return session;
        const socket = new Proxy(session, {
          get(target, key) {
            if (key !== "listEntryStates") return Reflect.get(target, key);
            return async (request: Parameters<typeof session.listEntryStates>[0]) => {
              await onPull(session);
              return session.listEntryStates(request);
            };
          },
        });
        return socket;
      },
    },
  }, {
    contentRuntime: (pushDeps ?? shared).contentRuntime,
    ...testSelection({ vaultConfigRules: { enabled: !!poll } }),
    ...(release && { release }),
    ...(scanner && { scan: scanHost({ ...shared, scanner }) }),
    pull,
    push: pushDeps ? push : {
      ...push,
      async authorize() {
        if (current) await onPush?.(current);
        return push.authorize();
      },
    },
  });
  if (store) loop.setStore(store);
  return loop;
}
