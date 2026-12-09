import type { SyncRuntimeDeps } from "../host/platform";
import { isRemoteVaultUnavailableError, remoteVaultUnavailableFromWebSocketClose, type SyncTokenResponse } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { serverErrorFields } from "../remote/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeConnectionError, SyncRealtimeError, type SyncStorageStatus } from "../realtime-contracts";
import type { Timer } from "./contracts";
import type { SyncRealtimeClient } from "../remote/realtime/client";
import { isOffline } from "@synch/sync-transport/http";
import { AutoSyncTimers } from "./timers";

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

type Client = Pick<SyncRealtimeClient, "openSession">;

export function socketIO(
  deps: SyncRuntimeDeps,
  client: Client,
) {
  const timers = new AutoSyncTimers();

  return {
    async open(token: SyncTokenResponse, cursor: number) {
      const source = await client.openSession(deps.getApiBaseUrl(), token, cursor);
      return source.transport();
    },
    unavailableClose: (code: number, reason: string, vault: string) =>
      remoteVaultUnavailableFromWebSocketClose({ code, reason }, vault),
    mismatch,
    errorFacts(error: unknown) {
      return {
        ...serverErrorFields(error),
        realtime: error instanceof SyncRealtimeError,
        unavailable: isRemoteVaultUnavailableError(error),
        connection: error instanceof SyncRealtimeConnectionError,
        rules: error instanceof DeviceFileRulesChangedError,
      };
    },
    storage: (status: SyncStorageStatus | null) => deps.setStorageStatus(status),
    offline: () => isOffline(deps.isOffline),
    armed: (timer: Timer) => timers.has(timer),
    timer: (timer: Timer, delay?: number, fire?: () => void) => timers.set(timer, delay, fire),
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
    priority: (error: unknown) => error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
  };
}
