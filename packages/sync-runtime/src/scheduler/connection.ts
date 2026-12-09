import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { operationKeys } from "../host/keys";
import { blobFetch } from "../host/remote";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncStore } from "../store/ports";
import { isRemoteVaultUnavailableError } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeError, type SyncRealtimeCallbacks } from "../realtime-contracts";
import type { StateCoordinator, SyncRuntime } from "../bindings.js";
import { syncStateCoordinator } from "../state/coordination";
import { socketCloseError } from "../remote/realtime/socket";
import type { ConnectionIO, IsolatedIO, ReplicaIO, SyncAutoLoopDeps } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { AutoSyncTimers } from "./timers";

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

function requireStore(store: ReturnType<SyncAutoLoopDeps["getSyncStore"]>) {
  if (!store) throw new Error("Sync store is not initialized.");
  return store;
}

interface Callbacks {
  history(): HistoryIO;
  localQueued(): void;
  registerVaultEvents(): void;
  refreshSyncProgress(): Promise<void>;
  release(): Promise<void>;
}

export interface SessionHost extends ConnectionIO, Callbacks {
  coordinator(store: SyncStore): StateCoordinator;
  replica(): ReplicaIO;
}

// Socket callbacks and timers can fire only after the runtime has been constructed.
export function schedulerConnection(
  deps: SyncAutoLoopDeps,
  runtime: () => SyncRuntime,
  callbacks: Callbacks,
): SessionHost {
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
      onStorageStatusUpdated: guard(status => deps.onStorageStatusChange?.(status)),
      onPolicyUpdated: guard((_policy, status) => {
        if (runtime().watchingStorage) deps.onStorageStatusChange?.(status);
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
      const store = requireStore(deps.getSyncStore());
      return { signal, token: await deps.getSyncToken(), cursor: () => store.getCursor() };
    },
    cursor: auth => auth.cursor(),
    open: ({ token, signal }, cursor) => deps.realtimeClient.openSession(
      deps.getApiBaseUrl(), token, cursor, socketCallbacks(signal, token.vaultId), signal,
    ),
    abort() {
      const previous = lifetime;
      lifetime = new AbortController();
      previous.abort();
    },
    mismatch,
    classify(error) {
      if (isCursorAheadOfServerError(error)) return "history";
      if (isRemoteVaultUnavailableError(error)) return "unavailable";
      if (isSyncPausedError(error)) return "paused";
      if (isRealtimeConnectionError(error)) return "connection";
      if (error instanceof DeviceFileRulesChangedError) return "rules";
      return undefined;
    },
    failed: error => deps.onError?.(error),
    terminalStop: reason => deps.onTerminalStop?.(reason),
    unavailable: error => { void deps.onRemoteVaultUnavailable?.(error); },
    state: name => deps.onConnectionStateChange?.(name),
    base: deps.reconnectDelayMs ?? 3_000,
    max: deps.reconnectMaxDelayMs ?? 30_000,
    storage: session => deps.onStorageStatusChange?.(session ? {
      storageUsedBytes: session.storageUsedBytes, storageLimitBytes: session.storageLimitBytes,
    } : null),
    availability: enabled => deps.onPresenceAvailabilityChanged?.(enabled),
    resetPresence: () => deps.onPresenceSessionReset?.(),
    unblock: async session => (await deps.unblockFileSizeBlockedMutations?.(session) ?? 0) > 0,
    coordinator: store => syncStateCoordinator(store).share(),
    ...callbacks,
    replica: () => replicaIO(deps, replicaLifetime.signal),
    isolatedHistory: () => isolatedIO(deps, historyLifetime.signal),
    cancelReplica: () => replicaLifetime.abort(),
    cancelHistory() {
      const previous = historyLifetime;
      historyLifetime = new AbortController();
      previous.abort();
    },
    armed: timer => timers.has(timer),
    timer: (timer, delay) => timers.set(timer, delay),
    debounce: deps.pushDebounceMs,
    retryBase: deps.syncRetryBaseDelayMs,
    retryMax: deps.syncRetryMaxDelayMs,
    defer: () => deps.shouldDeferSyncWork?.() ?? false,
    notify: deferred => deferred ? deps.onSyncDeferred?.() : deps.onSyncScheduled?.(),
    idle: () => deps.onIdle?.(),
    polling: () => deps.polling?.enabled() ?? false,
    pollReady: () => deps.polling?.ready() ?? false,
    pollChanged: () => deps.polling?.notify(),
    scanError: error => deps.polling?.onError(error),
    ...deps.runtime,
    quota: async () => { await deps.onStorageQuotaExceeded?.(); },
    stopQuota() {
      deps.onTerminalStop?.({ type: "storage_quota_exceeded" });
    },
    tables: () => requireStore(deps.getSyncStore()),
    deferred: async id => !!await deps.isDeferredEntry?.(id),
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
    priority: error => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
    retryScheduled: retry => deps.onRetryScheduled?.(retry),
  };
}

function isolatedIO(deps: SyncAutoLoopDeps, signal: AbortSignal, store = deps.getSyncStore()): IsolatedIO {
  let close: (() => void) | undefined;
  return {
    aborted: () => signal.aborted,
    mismatch,
    cursor: () => requireStore(store).getCursor(),
    token: () => deps.getSyncToken(),
    open(token, cursor, events) {
      close = () => events.close();
      signal.addEventListener("abort", close, { once: true });
      return deps.realtimeClient.openSession(deps.getApiBaseUrl(), token, cursor, {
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

function replicaIO(deps: SyncAutoLoopDeps, signal: AbortSignal): ReplicaIO {
  const store = deps.getSyncStore();
  return {
    ...isolatedIO(deps, signal, store),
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
