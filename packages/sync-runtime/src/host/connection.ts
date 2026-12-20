import { apiHostname } from "./deployment";
import type { SyncEngineDeps } from "./platform";
import { isRemoteVaultUnavailableError, remoteVaultUnavailableFromWebSocketClose, type SyncTokenResponse } from "@synch/sync-transport/access";
import { RecoveryPendingDependenciesError } from "../errors";
import { serverErrorFields } from "../transport/sync-pause";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { rejection, SyncRealtimeConnectionError, SyncRealtimeError, type SyncStorageStatus } from "../transport/realtime/contracts";
import { hostTimers } from "@synch/sync-transport/platform";
import type { SyncRealtimeClient } from "../transport/realtime/client";
import { isOffline } from "@synch/sync-transport/http";

export type SessionClient = Pick<SyncRealtimeClient, "openSession">;

export function socketIO(
  deps: SyncEngineDeps,
  client: SessionClient,
) {
  return {
    async localDeployment() {
      const base = deps.getApiBaseUrl();
      if (!deps.readDeployment) throw new Error("Missing sync deployment store");
      const stored = await deps.readDeployment(base);
      if (base !== deps.getApiBaseUrl()) throw new Error("Sync server changed during local work");
      return [apiHostname(base), stored] as const;
    },
    hello(lastKnownCursor: number) {
      return { lastKnownCursor, clientType: deps.clientInfo?.type, clientVersion: deps.clientInfo?.version };
    },
    async open(token: SyncTokenResponse, cursor: number) {
      const base = deps.getApiBaseUrl();
      const { vaultId, localVaultId } = token;
      const source = await client.openSession(base, token, cursor);
      const transport = source.transport(async () => {
        if (deps.getApiBaseUrl() !== base) return;
        const fresh = await deps.getSyncToken({ forceRefresh: true });
        if (deps.getApiBaseUrl() === base && fresh.vaultId === vaultId && fresh.localVaultId === localVaultId) {
          return fresh.token;
        }
      });
      // Use the same base as openSession even if settings changed while it opened.
      return {
        transport,
        hostname: apiHostname(base),
        async confirmDeployment(observed: "v2" | "v3") {
          if (!deps.confirmDeployment) throw new Error("Missing sync deployment store");
          return deps.confirmDeployment(base, observed);
        },
      };
    },
    unavailableClose: (code: number, reason: string, vault: string) =>
      remoteVaultUnavailableFromWebSocketClose({ code, reason }, vault),
    rejection,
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
