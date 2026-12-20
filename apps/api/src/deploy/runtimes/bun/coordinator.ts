import type { Database } from "bun:sqlite";
import type { VerifiedVaultAccess } from "../../../server/engine";
import { formatLogError } from "../../../server/platform/logging";

import {
  createCoordinatorApplication,
  type CoordinatorApplicationConfig,
} from "../../../server/composition/coordinator";
import type { AppDb } from "../../../server/db/client";
import type { ClientSocketMessage } from "../../../server/modules/sync";
import type { SocketSession } from "../../../server/engine";
import type { BlobObjectStorage } from "../../../server/modules/sync";
import { BunMaintenanceScheduler } from "./maintenance-scheduler";
import { BunSocketGateway } from "./socket-gateway";
import { SqliteCoordinatorStorageHandle } from "./storage-handle";
import { SqliteCoordinatorStorage } from "./storage-lifecycle";
import { VaultLockRegistry } from "./vault-lock";

const ALARM_FAILURE_RETRY_MS = 30 * 1000;

export interface BunCoordinatorSharedDeps extends Pick<
  CoordinatorApplicationConfig,
  "policyReader" | "configuredLimits"
> {
  db: AppDb;
  blobStorage: BlobObjectStorage;
  syncTokenSecret: string;
  syncTokenTtlSeconds?: number;
}

/**
 * Per-vault coordinator, one SQLite file per vault (mirroring one Durable
 * Object per vault). The shared `createCoordinatorApplication` owns the
 * service graph; this runtime supplies SqliteCoordinatorStorage,
 * BunSocketGateway and BunMaintenanceScheduler in place of DO adapters.
 *
 * Keep socket messages ordered independently of access changes and vault
 * lifecycle operations. A message waiting for quota must let a pause,
 * revocation or purge take effect before it resumes.
 */
export function createBunCoordinatorRuntime(
  vaultId: string,
  sqlite: Database,
  deps: BunCoordinatorSharedDeps,
) {
  const lifecycle = new VaultLockRegistry();
  const socketMessages = new VaultLockRegistry();
  const storage = new SqliteCoordinatorStorage(sqlite);
  const storageHandle = new SqliteCoordinatorStorageHandle(sqlite);
  const socketService = new BunSocketGateway();

  // `handleAlarm` isn't available until `application` is constructed below,
  // but the scheduler needs a callback now - same forward-reference-via-
  // closure pattern the coordinator's own test helpers use for the DO path.
  const maintenanceScheduler = new BunMaintenanceScheduler(storageHandle, async () => {
    try {
      await application.services.handleAlarm();
    } catch (error) {
      // Mirrors `SyncCoordinator.alarm()`'s catch: an unhandled rejection
      // here would crash the whole Bun process (unlike a DO, where a
      // failed alarm invocation only affects that one object).
      console.error("[bun-coordinator] maintenance alarm failed", formatLogError(error));
      maintenanceScheduler.retryAfter(ALARM_FAILURE_RETRY_MS);
    }
  });
  const application = createCoordinatorApplication(
    {
      db: deps.db,
      storage,
      storageHandle,
      blobStorage: deps.blobStorage,
      socketGateway: socketService,
      socketHandshake: null,
      socketCounter: { count: () => socketService.socketCount() },
      maintenanceScheduler,
    },
    {
      policyReader: deps.policyReader,
      configuredLimits: deps.configuredLimits,
      databaseLimitBytes: 10_000_000_000,
      syncTokenSecret: deps.syncTokenSecret,
      syncTokenTtlSeconds: deps.syncTokenTtlSeconds,
    },
  );

  const ready = (async () => {
    await storage.migrate();
    // Bun policies are process configuration. Refresh lazily opened existing
    // vaults before requests or maintenance; historical expiry dates stay intact.
    await application.prepareStoredVault(vaultId);
    await maintenanceScheduler.ensureArmed();
  })();

  return {
    // Check the local pause and revocations without queuing behind blob writes.
    authorizeSyncAccess: (input: VerifiedVaultAccess) =>
      ready.then(() => application.authorizeSyncAccess(input)),
    app: {
      fetch: (request: Request) => {
        const path = new URL(request.url).pathname;
        // The engine admits and drains storage work independently. Holding the
        // lifecycle lock across a stream would block revocation and pause.
        if (
          path.startsWith(`/internal/v1/vaults/${vaultId}/blobs/`) ||
          path.startsWith("/v1/sync/")
        ) {
          return application.app.fetch(request);
        }
        return lifecycle.run(vaultId, () => application.app.fetch(request));
      },
    },
    services: {
      handleSocketClose: () =>
        lifecycle.run(vaultId, () => application.services.handleSocketClose()),
    },
    socketMessageHandler: {
      handle: (connectionId: string, message: ClientSocketMessage) => {
        // A waiting data request must never delay a heartbeat or credential renewal.
        return message.type === "heartbeat" || message.type === "reauthenticate"
          ? application.socketMessageHandler.handle(connectionId, message)
          : application.socketMessageHandler.enqueue(connectionId, message, (work) =>
              socketMessages.run(vaultId, work),
            );
      },
      handleDisconnect: (connectionId: string) => {
        application.services.files.disconnect(connectionId);
        return socketMessages.run(vaultId, () => {
          application.socketMessageHandler.handleDisconnect(connectionId);
        });
      },
    },
    socketConnectionService: {
      // No await/lock queue between this local check and native socket acceptance.
      assertSessionAccess: (session: SocketSession) =>
        application.services.assertSessionAccess(session),
      prepareSocketSession: (token: string | null, id: string) =>
        lifecycle.run(vaultId, () => application.services.prepareSocketSession(token, id)),
      completeSocketOpen: (session: SocketSession) =>
        lifecycle.run(vaultId, () => application.services.completeSocketOpen(session)),
    },
    socketGateway: socketService,
    ready,
    close: async () => {
      await application.stopMaintenance();
      application.dispose();
      maintenanceScheduler.dispose();
      // Finalize outstanding Drizzle statements before releasing the exclusive WAL lock.
      sqlite.close(true);
    },
  };
}

export type BunCoordinatorRuntime = ReturnType<typeof createBunCoordinatorRuntime>;
