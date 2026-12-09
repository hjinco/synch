import type { SyncRuntimeDeps } from "../host/platform";
import { isRemoteVaultUnavailableError, remoteVaultUnavailableFromWebSocketClose, type SyncTokenResponse } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { isSyncPausedError } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeError, type SyncStorageStatus } from "../realtime-contracts";
import type { SyncRuntime } from "../bindings.js";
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

  return {
    async open(token: SyncTokenResponse, cursor: number) {
      const source = await client.openSession(deps.getApiBaseUrl(), token, cursor);
      return source.transport();
    },
    unavailableClose: (code: number, reason: string, vault: string) =>
      remoteVaultUnavailableFromWebSocketClose({ code, reason }, vault),
    mismatch,
    classify(error: unknown): ErrorKind | undefined {
      if (isCursorAheadOfServerError(error)) return "history";
      if (isRemoteVaultUnavailableError(error)) return "unavailable";
      if (isSyncPausedError(error)) return "paused";
      if (isRealtimeConnectionError(error)) return "connection";
      if (error instanceof DeviceFileRulesChangedError) return "rules";
      return undefined;
    },
    storage: (status: SyncStorageStatus | null) => deps.setStorageStatus(status),
    offline: () => isOffline(deps.isOffline),
    armed: (timer: Timer) => timers.has(timer),
    timer: (timer: Timer, delay?: number) => timers.set(timer, delay),
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
    priority: (error: unknown) => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
  };
}
