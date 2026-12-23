import type { EngineRuntime } from "./application/ports/runtime";
import { systemRuntime } from "./adapters/runtime";
import type { SyncAccessSnapshot, VerifiedVaultAccess } from "./domain/access/decisions";
import { sameSocketAuthorization } from "./domain/access/socket-policy";
import { CoordinatorSyncAccessService } from "./application/access/sync-access-service";
import { createOperations, type OperationConfig } from "./operations";
import type { SyncTokenVerifier } from "./application/ports/token-verifier";
import type { VaultSyncStatusWriter } from "./application/ports/health-store";
import {
  CoordinatorHealthStore,
  type CoordinatorSocketCounter,
} from "./adapters/sqlite/health-store";
import type { CoordinatorStorageHandle } from "./adapters/sqlite/storage-handle";
import { SqliteSyncAccessStore } from "./adapters/sqlite/sync-access-store";
import { SqliteCoordinatorUnitOfWork } from "./adapters/sqlite/unit-of-work";
import { StaleSocketSessionError } from "./application/errors";
import type { EntrySession } from "./application/ports/session";
import { HealthService } from "./application/maintenance/health-service";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "./domain/vault-health/health-policy";

export type VaultEngineDependencies = OperationConfig & {
  runtime?: EngineRuntime;
  storageHandle: CoordinatorStorageHandle;
  socketCounter: CoordinatorSocketCounter;
  statusWriter: VaultSyncStatusWriter;
  readAccess: (vaultId: string) => Promise<SyncAccessSnapshot>;
  createVerifier: (requireAccess: (access: VerifiedVaultAccess) => void) => SyncTokenVerifier;
  authorizationLifetimeMs: number;
};

export function createVaultEngine(deps: VaultEngineDependencies) {
  const runtime = deps.runtime ?? systemRuntime;
  const healthStore = new CoordinatorHealthStore(deps.storageHandle, deps.socketCounter);
  const healthService = new HealthService(
    runtime.now,
    healthStore,
    deps.statusWriter,
    deps.cursorActiveTtlMs ?? DEFAULT_CURSOR_ACTIVE_TTL_MS,
    deps.maintenanceScheduler,
  );
  const unitOfWork = new SqliteCoordinatorUnitOfWork(deps.storageHandle, (at) =>
    healthService.noteSummaryRequest(at),
  );
  const { state: cursorStore } = unitOfWork.stores;
  const syncAccess = new CoordinatorSyncAccessService(
    runtime.now,
    new SqliteSyncAccessStore(deps.storageHandle),
    deps.socketGateway,
    deps.readAccess,
    deps.authorizationLifetimeMs,
    () => cursorStore.readSyncPause() !== null,
  );
  const syncTokenService = deps.createVerifier((access) => syncAccess.require(access));
  const requireVaultAccess = (session: EntrySession) =>
    syncAccess.require({
      vaultId: session.vaultId,
      userId: session.userId,
      accessVersion: session.accessVersion ?? 1,
    });
  const requireSessionAccess = (session: EntrySession) => {
    const now = runtime.now();
    if (!(session.authExpiresAt > now)) {
      // Entry requests can outlive their snapshot while waiting for admission or blob preflight.
      const current =
        session.connectionId && deps.socketGateway.readSocketSession(session.connectionId);
      if (
        !current ||
        !(current.authExpiresAt > now) ||
        !sameSocketAuthorization(session, current)
      ) {
        throw new StaleSocketSessionError();
      }
    }
    requireVaultAccess(session);
  };
  return {
    ...createOperations({
      ...deps,
      runtime,
      unitOfWork,
      healthStore,
      healthService,
      syncTokenService,
      requireSessionAccess,
      requireVaultAccess,
    }),
    access: {
      authorizeSyncAccess: async (input: VerifiedVaultAccess) =>
        syncAccess.authorizeVerified(input),
      refreshSharing: (vaultId: string) => syncAccess.refresh(vaultId),
      authorize: syncTokenService.verifySyncToken.bind(syncTokenService),
    },
  };
}
