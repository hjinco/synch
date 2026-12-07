import { isRemoteVaultUnavailableError, remoteVaultUnavailableFromWebSocketClose } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeError, type SyncRealtimeCallbacks } from "../realtime-contracts";
import type { Operations } from "../wasm/bindings.js";
import { wasmRuntime } from "../wasm/runtime";
import type { ConnectionIO, IsolatedIO, ReplicaIO } from "../wasm/scheduler-ports";
import type { SyncAutoLoopDeps } from "./contracts";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { AutoSyncTimers } from "./timers";

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

function requireStore(store: ReturnType<SyncAutoLoopDeps["getSyncStore"]>) {
  if (!store) throw new Error("Sync store is not initialized.");
  return store;
}

export function connectionIO(
  deps: SyncAutoLoopDeps, ops: () => Operations, lifetimes: Pick<ConnectionIO, "cancelHistory" | "cancelReplica">,
): ConnectionIO {
  let lifetime = new AbortController();

  const timers = new AutoSyncTimers(timer => { void ops().tick(io, timer); });

  function callbacks(signal: AbortSignal, vaultId: string): SyncRealtimeCallbacks {
    const guard = <Args extends unknown[]>(callback: (...args: Args) => void) =>
      (...args: Args) => {
        if (!signal.aborted && ops().active()) callback(...args);
      };
    return {
      onCursorAdvanced: guard(() => { void ops().requestPull(io); }),
      onStorageStatusUpdated: guard(status => deps.onStorageStatusChange?.(status)),
      onPolicyUpdated: guard((_policy, status) => {
        if (ops().watchingStorage) deps.onStorageStatusChange?.(status);
        if (signal.aborted) return;
        void ops().applyPolicy(io);
      }),
      onPresenceUpdated: guard(update => deps.onPresenceUpdated?.(update)),
      onPresenceCleared: guard(id => deps.onPresenceCleared?.(id)),
      onPresenceAvailabilityChanged: guard(enabled => ops().presenceAvailable(io, enabled)),
      onClose: guard(event => {
        if (wasmRuntime().isSyncPausedClose(event.code, event.reason)) {
          ops().terminate(io, { type: "sync_paused", error: new SyncRealtimeError("sync_paused", "vault sync is temporarily paused for repair") });
          return;
        }
        const unavailable = remoteVaultUnavailableFromWebSocketClose(event, vaultId);
        if (unavailable) ops().terminate(io, { type: "remote_vault_unavailable", error: unavailable });
        else ops().disconnected(io);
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
    terminal(error) {
      if (isCursorAheadOfServerError(error)) return { type: "sync_history_mismatch", error };
      if (isRemoteVaultUnavailableError(error)) return { type: "remote_vault_unavailable", error };
      if (isSyncPausedError(error)) return { type: "sync_paused", error };
      return undefined;
    },
    stopped(reason) {
      if (reason.type !== "remote_vault_unavailable") deps.onError?.(reason.error);
      deps.onTerminalStop?.(reason);
      if (reason.type === "remote_vault_unavailable") void deps.onRemoteVaultUnavailable?.(reason.error);
    },
    report(error) {
      if (isSyncPausedError(error)) ops().terminate(io, { type: "sync_paused", error });
      else if (!isRealtimeConnectionError(error)) deps.onError?.(error);
    },
    state: name => deps.onConnectionStateChange?.(name),
    base: deps.reconnectDelayMs ?? 3_000,
    max: deps.reconnectMaxDelayMs ?? 30_000,
    storage: session => deps.onStorageStatusChange?.(session ? {
      storageUsedBytes: session.storageUsedBytes, storageLimitBytes: session.storageLimitBytes,
    } : null),
    availability: enabled => deps.onPresenceAvailabilityChanged?.(enabled),
    resetPresence: () => deps.onPresenceSessionReset?.(),
    unblock: async session => (await deps.unblockFileSizeBlockedMutations?.(session) ?? 0) > 0,
    newlyIncluded: async () => await deps.hasNewlyIncludedFiles?.() ?? false,
    ...lifetimes,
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
    scan: () => {
      if (!deps.polling) throw new Error("Polling is not configured.");
      return deps.polling.reconcile();
    },
    changed: () => deps.polling?.notify(),
    scanError: error => deps.polling?.onError(error),
    pull: session => deps.pullOnce(session),
    push: (session, run, priorityEntryIds) => deps.pushPendingMutations(
      session, () => ops().shouldYieldPush(run), { priorityEntryIds },
    ),
    quota: async () => { await deps.onStorageQuotaExceeded?.(); },
    stopQuota() {
      deps.onTerminalStop?.({ type: "storage_quota_exceeded" });
    },
    revision: async id => (await requireStore(deps.getSyncStore()).getDirtyEntryMutation(id))?.baseRevision ?? null,
    deferred: async id => !!await deps.isDeferredEntry?.(id),
    async recover(session, ids) {
      if (!deps.recoverEntryStates) return false;
      await deps.recoverEntryStates(session, ids);
      return true;
    },
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
    priority: error => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
    reportSync(error) {
      if (!(error instanceof DeviceFileRulesChangedError)) io.report(error);
    },
    retryScheduled: retry => deps.onRetryScheduled?.(retry),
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
