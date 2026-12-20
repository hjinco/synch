import type { SyncTokenVerifier } from "../ports/token-verifier";
import { SocketConnectionService, type VaultInitializer } from "./socket-connection-service";
import { checkCursor } from "../../domain/replication/paging";
import type { HealthStateStore } from "../ports/health-store";
import type { LocalVaultConnectionStore } from "../ports/local-vault-connection-store";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import { publicLimits } from "../../domain/vault-health/state";
import type { MaintenanceScheduler } from "../ports/maintenance";
import type { SocketSession } from "../ports/session";

type Dependencies = {
  now: () => number;
  scheduler: MaintenanceScheduler;
  state: Pick<CoordinatorStateStore, "currentCursor" | "readVaultLimits">;
  connections: LocalVaultConnectionStore;
  verifier: SyncTokenVerifier;
  lifecycle: VaultInitializer & { isPurged(): boolean };
  requireAccess: (session: SocketSession) => void;
  healthStore: Pick<HealthStateStore, "readStorageStatus">;
  healthService: { scheduleSummaryFlush(): Promise<void> };
};

export function createConnections(deps: Dependencies) {
  const sessions = new SocketConnectionService(
    deps.now,
    deps.verifier,
    deps.lifecycle,
    deps.healthService,
    deps.requireAccess,
  );

  async function hello(session: SocketSession, lastKnownCursor: number) {
    checkCursor(lastKnownCursor, deps.state.currentCursor());
    deps.connections.recordLocalVaultConnection(session.userId, session.localVaultId, deps.now());
    const policy = publicLimits(deps.state.readVaultLimits());
    await deps.healthService.scheduleSummaryFlush();
    return {
      cursor: deps.state.currentCursor(),
      policy,
      storageStatus: deps.healthStore.readStorageStatus(),
    };
  }

  return {
    requireAccess: deps.requireAccess,
    prepare: sessions.prepareSocketSession.bind(sessions),
    prepareRenewal: sessions.prepareRenewal.bind(sessions),
    reauthenticateAfterMs: (session: SocketSession) =>
      Math.max(5_000, session.authExpiresAt - deps.now() - 60_000),
    assertSessionAccess: sessions.assertSessionAccess.bind(sessions),
    async opened(this: void, session: SocketSession) {
      await deps.scheduler.defer("socket_expiry", session.authExpiresAt, deps.now());
      await sessions.completeSocketOpen();
    },
    hello,
    async detach(this: void, session: SocketSession) {
      deps.connections.deleteLocalVaultConnection(session.userId, session.localVaultId);
      await deps.healthService.scheduleSummaryFlush();
    },
    async closed(this: void) {
      if (!deps.lifecycle.isPurged()) await deps.healthService.scheduleSummaryFlush();
    },
  };
}
