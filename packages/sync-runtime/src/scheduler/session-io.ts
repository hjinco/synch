import { remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import { SyncRealtimeError, type SyncRealtimeCallbacks } from "../realtime-contracts";
import type { Operations } from "../wasm/bindings.js";
import { wasmRuntime } from "../wasm/runtime";
import type { ConnectionIO, IsolatedIO, ReplicaIO } from "../wasm/scheduler-ports";
import type { SyncAutoLoopDeps } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import type { AutoSyncTimers } from "./timers";

interface Loop {
  scheduled: () => void;
  onConnected: () => void;
  requestPull: () => void;
  drainUnlessDeferred: () => void;
  handleTerminalError: (error: unknown) => boolean;
  handleError: (error: unknown) => void;
}

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

function requireStore(store: ReturnType<SyncAutoLoopDeps["getSyncStore"]>) {
  if (!store) throw new Error("Sync store is not initialized.");
  return store;
}

export function connectionIO(
  deps: SyncAutoLoopDeps, ops: () => Operations, timers: AutoSyncTimers, loop: Loop,
): ConnectionIO {
  let lifetime = new AbortController();

  function callbacks(signal: AbortSignal, vaultId: string): SyncRealtimeCallbacks {
    const guard = <Args extends unknown[]>(callback: (...args: Args) => void) =>
      (...args: Args) => {
        if (!signal.aborted && ops().active()) callback(...args);
      };
    return {
      onCursorAdvanced: guard(loop.requestPull),
      onStorageStatusUpdated: guard(status => deps.onStorageStatusChange?.(status)),
      onPolicyUpdated: guard((_policy, status) => {
        if (ops().watchingStorage) deps.onStorageStatusChange?.(status);
        if (signal.aborted) return;
        void ops().applyPolicy(io).then(changed => {
          if (changed) loop.drainUnlessDeferred();
        });
      }),
      onPresenceUpdated: guard(update => deps.onPresenceUpdated?.(update)),
      onPresenceCleared: guard(id => deps.onPresenceCleared?.(id)),
      onPresenceAvailabilityChanged: guard(enabled => ops().presenceAvailable(io, enabled)),
      onClose: guard(event => {
        if (wasmRuntime().isSyncPausedClose(event.code, event.reason)) {
          loop.handleError(new SyncRealtimeError("sync_paused", "vault sync is temporarily paused for repair"));
          return;
        }
        const unavailable = remoteVaultUnavailableFromWebSocketClose(event, vaultId);
        if (!unavailable || !loop.handleTerminalError(unavailable)) ops().disconnected(io);
      }),
      onError: guard(error => {
        if (!isCursorAheadOfServerError(error)) io.report(error);
      }),
    };
  }

  const io: ConnectionIO = {
    async credentials() {
      const { signal } = lifetime;
      const store = requireStore(deps.getSyncStore());
      return { signal, token: await deps.getSyncToken(), cursor: () => store.getCursor() };
    },
    cursor: auth => auth.cursor(),
    open: ({ token, signal }, cursor) => deps.realtimeClient.openSession(
      deps.getApiBaseUrl(), token, cursor, callbacks(signal, token.vaultId), signal,
    ),
    abort() {
      const previous = lifetime;
      lifetime = new AbortController();
      previous.abort();
    },
    mismatch,
    terminal: loop.handleTerminalError,
    report(error) {
      if (!isRealtimeConnectionError(error)) loop.handleError(error);
    },
    state: name => deps.onConnectionStateChange?.(name),
    base: deps.reconnectDelayMs ?? 3_000,
    max: deps.reconnectMaxDelayMs ?? 30_000,
    retrying: () => timers.has("reconnect"),
    retry: delay => timers.set("reconnect", () => { void ops().connect(io); }, delay),
    cancelRetry: () => timers.clear("reconnect"),
    storage: session => deps.onStorageStatusChange?.(session ? {
      storageUsedBytes: session.storageUsedBytes, storageLimitBytes: session.storageLimitBytes,
    } : null),
    availability: enabled => deps.onPresenceAvailabilityChanged?.(enabled),
    resetPresence: () => deps.onPresenceSessionReset?.(),
    unblock: async session => (await deps.unblockFileSizeBlockedMutations?.(session) ?? 0) > 0,
    newlyIncluded: async () => await deps.hasNewlyIncludedFiles?.() ?? false,
    scheduled: loop.scheduled,
    ready: loop.onConnected,
  };
  return io;
}

export function isolatedIO(deps: SyncAutoLoopDeps, signal: AbortSignal, store = deps.getSyncStore()): IsolatedIO {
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

export function replicaIO(deps: SyncAutoLoopDeps, signal: AbortSignal): ReplicaIO {
  const store = deps.getSyncStore();
  return {
    ...isolatedIO(deps, signal, store),
    dirty: async () => (await requireStore(store).listDirtyEntries(1)).length > 0,
    blocked: async reason => (await requireStore(store).listBlockedDirtyEntriesByReason(reason)).length > 0,
    pull: session => deps.pullOnce(session, "read-only"),
  };
}
