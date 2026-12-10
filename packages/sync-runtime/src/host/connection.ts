import type { SyncRuntimeDeps } from "./platform";
import { isRemoteVaultUnavailableError, remoteVaultUnavailableFromWebSocketClose, type SyncTokenResponse } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { serverErrorFields } from "../transport/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { SyncRealtimeConnectionError, SyncRealtimeError, type SyncStorageStatus } from "../transport/realtime/contracts";
import { hostTimers } from "@synch/sync-transport/platform";
import type { SyncRealtimeClient } from "../transport/realtime/client";
import { isOffline } from "@synch/sync-transport/http";

function mismatch(message: string) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}

export type SessionClient = Pick<SyncRealtimeClient, "openSession">;

export function socketIO(
  deps: SyncRuntimeDeps,
  client: SessionClient,
) {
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
        dependencies: error instanceof RecoveryPendingDependenciesError ? error.entryIds : undefined,
      };
    },
    storage: (status: SyncStorageStatus | null) => deps.setStorageStatus(status),
    offline: () => isOffline(deps.isOffline),
    timer(repeat: boolean, delay: number, fire: () => void) {
      const clock = hostTimers();
      if (repeat) {
        const handle = clock.setInterval(fire, delay);
        return () => clock.clearInterval(handle);
      }
      const handle = clock.setTimeout(fire, delay);
      return () => clock.clearTimeout(handle);
    },
    stale: () => new SyncRealtimeError("stale_revision",
      "Sync could not reconcile an outdated file revision. Local changes are preserved; retrying with backoff."),
  };
}
