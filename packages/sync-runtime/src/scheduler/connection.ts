import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { keySource } from "../crypto/web-crypto";
import { blobFetch } from "../host/remote";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncRuntimeDeps } from "../host/platform";
import type { SyncStore } from "../store/ports";
import { isRemoteVaultUnavailableError, type SyncTokenResponse } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeError, type SyncRealtimeCallbacks, type SyncRealtimeSession } from "../realtime-contracts";
import type { IsolatedEvents, SyncRuntime } from "../bindings.js";
import { syncStateCoordinator } from "../state/coordination";
import { socketCloseError } from "../remote/realtime/socket";
import type { ErrorKind, Timer } from "./contracts";
import type { SyncRealtimeClient } from "../remote/realtime/client";
import { isOffline } from "@synch/sync-transport/http";
import { isCursorAheadOfServerError, isRealtimeConnectionError } from "./errors";
import { AutoSyncTimers } from "./timers";

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

type Client = Pick<SyncRealtimeClient, "openSession">;

export function socketIO(
  deps: SyncRuntimeDeps,
  runtime: () => SyncRuntime,
  client: Client,
) {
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
    open(token: SyncTokenResponse, cursor: number, signal: AbortSignal, events?: IsolatedEvents) {
      const callbacks: SyncRealtimeCallbacks = events ? {
        onCursorAdvanced() {},
        onStorageStatusUpdated() {},
        onPolicyUpdated() {},
        onPresenceUpdated() {},
        onPresenceCleared() {},
        onPresenceAvailabilityChanged() {},
        onClose() {},
        onError: error => events.fail(error),
      } : socketCallbacks(signal, token.vaultId);
      return client.openSession(deps.getApiBaseUrl(), token, cursor, callbacks, signal);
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
    armed: (timer: Timer) => timers.has(timer),
    timer: (timer: Timer, delay?: number) => timers.set(timer, delay),
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
    priority: (error: unknown) => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
  };
}

export type HistoryIO = ReturnType<typeof historyIO>;

export function historyIO(deps: SyncContentRuntimeDeps & {
  getRemoteVaultKey(): Uint8Array;
  getSyncToken(): Promise<{ vaultId: string }>;
  blobClient: SyncBlobClient;
}) {
  return {
    ...keySource(deps),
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
