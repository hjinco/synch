import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { operationKeys } from "../host/keys";
import { blobFetch } from "../host/remote";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncRuntimeDeps } from "../host/platform";
import type { SyncStore } from "../store/ports";
import { isRemoteVaultUnavailableError } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeError, type SyncRealtimeCallbacks } from "../realtime-contracts";
import type { SyncRuntime } from "../bindings.js";
import { syncStateCoordinator } from "../state/coordination";
import { socketCloseError } from "../remote/realtime/socket";
import type { Credentials, ErrorKind, IsolatedIO, ReplicaIO, Timer } from "./contracts";
import type { SyncRealtimeSession } from "../realtime-contracts";
import type { SyncRealtimeClient } from "../remote/realtime/client";
import { isOffline } from "@synch/sync-transport/http";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { AutoSyncTimers } from "./timers";

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

function requireStore(store: SyncStore | undefined) {
  if (!store) throw new Error("Sync store is not initialized.");
  return store;
}

type Client = Pick<SyncRealtimeClient, "openSession">;

export function socketIO(
  deps: SyncRuntimeDeps,
  runtime: () => SyncRuntime,
  client: Client,
) {
  const replicaLifetime = new AbortController();
  let historyLifetime = new AbortController();
  let lifetime = new AbortController();

  const timers = new AutoSyncTimers(timer => { void runtime().tick(timer); });

  function socketCallbacks(signal: AbortSignal, vaultId: string): SyncRealtimeCallbacks {
    const guard = <Args extends unknown[]>(callback: (...args: Args) => void) =>
      (...args: Args) => {
        if (!signal.aborted && runtime().active()) callback(...args);
      };
    return {
      onCursorAdvanced: guard(() => { void runtime().requestPull(); }),
      onStorageStatusUpdated: guard(status => deps.setStorageStatus(status)),
      onPolicyUpdated: guard((_policy, status) => {
        if (runtime().watchingStorage) deps.setStorageStatus(status);
        if (signal.aborted) return;
        void runtime().applyPolicy();
      }),
      onPresenceUpdated: guard(update => deps.onPresenceUpdated?.(update)),
      onPresenceCleared: guard(id => deps.onPresenceCleared?.(id)),
      onPresenceAvailabilityChanged: guard(enabled => runtime().presenceAvailable(enabled)),
      onClose: guard(event => runtime().closed(socketCloseError(event, vaultId))),
      onError: guard(error => runtime().realtimeError(error)),
    };
  }

  return {
    async credentials() {
      const { signal } = lifetime;
      const store = requireStore(runtime().store);
      return { signal, token: await deps.getSyncToken(), cursor: () => store.getCursor() };
    },
    cursor: (auth: Credentials) => auth.cursor(),
    open: ({ token, signal }: Credentials, cursor: number) => client.openSession(
      deps.getApiBaseUrl(), token, cursor, socketCallbacks(signal, token.vaultId), signal,
    ),
    abort() {
      const previous = lifetime;
      lifetime = new AbortController();
      previous.abort();
    },
    mismatch,
    classify(error: unknown): ErrorKind | undefined {
      if (isCursorAheadOfServerError(error)) return "history";
      if (isRemoteVaultUnavailableError(error)) return "unavailable";
      if (isSyncPausedError(error)) return "paused";
      if (isRealtimeConnectionError(error)) return "connection";
      if (error instanceof DeviceFileRulesChangedError) return "rules";
      return undefined;
    },
    storage: (session: SyncRealtimeSession | null) => deps.setStorageStatus(session ? {
      storageUsedBytes: session.storageUsedBytes, storageLimitBytes: session.storageLimitBytes,
    } : null),
    coordinator: (store: SyncStore) => syncStateCoordinator(store).share(),
    offline: () => isOffline(deps.isOffline),
    replica: () => replicaIO(deps, client, replicaLifetime.signal, runtime().store),
    isolatedHistory: () => isolatedIO(deps, client, historyLifetime.signal, runtime().store),
    cancelReplica: () => replicaLifetime.abort(),
    cancelHistory() {
      const previous = historyLifetime;
      historyLifetime = new AbortController();
      previous.abort();
    },
    armed: (timer: Timer) => timers.has(timer),
    timer: (timer: Timer, delay?: number) => timers.set(timer, delay),
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
    priority: (error: unknown) => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
  };
}

function isolatedIO(deps: SyncRuntimeDeps, client: Client, signal: AbortSignal, store: SyncStore | undefined): IsolatedIO {
  let close: (() => void) | undefined;
  return {
    aborted: () => signal.aborted,
    mismatch,
    cursor: () => requireStore(store).getCursor(),
    token: () => deps.getSyncToken(),
    open(token, cursor, events) {
      close = () => events.close();
      signal.addEventListener("abort", close, { once: true });
      return client.openSession(deps.getApiBaseUrl(), token, cursor, {
        onCursorAdvanced() {},
        onStorageStatusUpdated() {},
        onPolicyUpdated() {},
        onPresenceUpdated() {},
        onPresenceCleared() {},
        onPresenceAvailabilityChanged() {},
        onClose() {},
        onError: error => events.fail(error),
      }, signal);
    },
    detach() {
      if (close) signal.removeEventListener("abort", close);
    },
  };
}

function replicaIO(deps: SyncRuntimeDeps, client: Client, signal: AbortSignal, store: SyncStore | undefined): ReplicaIO {
  return {
    ...isolatedIO(deps, client, signal, store),
    tables: () => requireStore(store),
  };
}

export type HistoryIO = ReturnType<typeof historyIO>;

export function historyIO(deps: SyncContentRuntimeDeps & {
  getStore(): SyncStore;
  getRemoteVaultKey(): Uint8Array;
  getSyncToken(): Promise<{ vaultId: string }>;
  blobClient: SyncBlobClient;
}) {
  return {
    cipher: operationKeys(() => deps.getRemoteVaultKey()).cipher,
    store: () => deps.getStore(),
    blobs: blobFetch(deps),
    text(bytes: Uint8Array) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return null;
      }
    },
  };
}
