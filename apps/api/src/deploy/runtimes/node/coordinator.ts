import { formatLogError } from "../../../server/platform/logging";
import type { VerifiedVaultAccess } from "../../../server/features/sync-coordinator/application/services/sync-access-service";
import type Database from "better-sqlite3";

import { createCoordinatorApplication, type CoordinatorApplicationConfig } from "../../../server/composition/coordinator";
import type { AppDb } from "../../../server/db/client";
import type { BlobObjectStorage } from "../../../server/features/sync-blob-transfer/application/ports/outbound/blob-object-storage";
import { NodeMaintenanceScheduler } from "./node-maintenance-scheduler";
import { NodeSocketGateway } from "./node-service";
import { SqliteCoordinatorStorageHandle } from "./storage-handle";
import { SqliteCoordinatorStorage } from "./storage-lifecycle";
import { VaultLockRegistry } from "./vault-lock";
import type { ClientControlMessage } from "../../../server/features/sync-coordinator/application/dto/protocol";
import type { SocketSession } from "../../../server/features/sync-coordinator/application/dto/types";

const ALARM_FAILURE_RETRY_MS = 30 * 1000;

export interface NodeCoordinatorSharedDeps extends Pick<CoordinatorApplicationConfig, "policyReader" | "configuredLimits"> {
	db: AppDb;
	blobStorage: BlobObjectStorage;
	syncTokenSecret: string;
	syncTokenTtlSeconds?: number;
}

/**
 * Per-vault coordinator, one SQLite file per vault (mirroring one Durable
 * Object per vault). The shared `createCoordinatorApplication` owns the
 * service graph; this runtime supplies SqliteCoordinatorStorage,
 * NodeSocketGateway and NodeMaintenanceScheduler in place of DO adapters.
 *
 * A Durable Object also serializes every request to a given instance via
 * input gates - two concurrent requests for the same vault never interleave
 * their storage access. A Node process has no such guarantee, so every
 * coordinator SQLite entry point (HTTP requests, socket messages, and
 * the socket connect/close lifecycle) is funneled through `vaultLock` to
 * reproduce that serialization. See `VaultLockRegistry` for why this is
 * necessary and what it doesn't cover (cross-process races, handled instead
 * by the process-level exclusive SQLite lock).
 */
export function createNodeCoordinatorRuntime(
	vaultId: string,
	sqlite: Database.Database,
	deps: NodeCoordinatorSharedDeps,
) {
	const vaultLock = new VaultLockRegistry();
	const storage = new SqliteCoordinatorStorage(sqlite);
	const storageHandle = new SqliteCoordinatorStorageHandle(sqlite);
	const socketService = new NodeSocketGateway();

	// `handleAlarm` isn't available until `application` is constructed below,
	// but the scheduler needs a callback now - same forward-reference-via-
	// closure pattern the coordinator's own test helpers use for the DO path.
	const maintenanceScheduler = new NodeMaintenanceScheduler(
		storageHandle,
		async () => {
			try {
				await vaultLock.run(vaultId, () => application.services.handleAlarm());
			} catch (error) {
				// Mirrors `SyncCoordinator.alarm()`'s catch: an unhandled rejection
				// here would crash the whole Node process (unlike a DO, where a
				// failed alarm invocation only affects that one object).
				console.error(
					"[node-coordinator] maintenance alarm failed",
					formatLogError(error),
				);
				maintenanceScheduler.retryAfter(ALARM_FAILURE_RETRY_MS);
			}
		},
	);
	const application = createCoordinatorApplication(
		{
			db: deps.db,
			storage,
			storageHandle,
			blobStorage: deps.blobStorage,
			socketGateway: socketService,
			socketCounter: { count: () => socketService.socketCount() },
			maintenanceScheduler,
		},
		{
			policyReader: deps.policyReader,
			configuredLimits: deps.configuredLimits,
			syncTokenSecret: deps.syncTokenSecret,
			syncTokenTtlSeconds: deps.syncTokenTtlSeconds,
		},
	);

	const ready = (async () => {
		await storage.migrate();
		// Node policies are process configuration. Refresh lazily opened existing
		// vaults before requests or maintenance; historical expiry dates stay intact.
		await application.prepareStoredVault(vaultId);
		await maintenanceScheduler.ensureArmed();
	})();

	return {
		// Check the local pause and revocations without queuing behind blob writes.
		authorizeSyncAccess: (input: VerifiedVaultAccess) =>
			ready.then(() => application.authorizeSyncAccess(input)),
		app: {
			fetch: (request: Request) =>
				vaultLock.run(vaultId, () => application.app.fetch(request)),
		},
		services: {
			handleSocketClose: () =>
				vaultLock.run(vaultId, () => application.services.handleSocketClose()),
		},
		socketMessageHandler: {
			handle: (connectionId: string, message: ClientControlMessage) =>
				vaultLock.run(vaultId, () =>
					application.socketMessageHandler.handle(connectionId, message),
				),
			handleDisconnect: (connectionId: string) =>
				vaultLock.run(vaultId, () => {
					application.socketMessageHandler.handleDisconnect(connectionId);
				}),
		},
		socketConnectionService: {
			// No await/lock queue between this local check and native socket acceptance.
			assertSessionAccess: (session: SocketSession) =>
				application.socketConnectionService.assertSessionAccess(session),
			prepareSocketSession: (token: string | null, id: string) =>
				vaultLock.run(vaultId, () =>
					application.socketConnectionService.prepareSocketSession(token, id),
				),
			completeSocketOpen: () =>
				vaultLock.run(vaultId, () =>
					application.socketConnectionService.completeSocketOpen(),
				),
		},
		socketGateway: socketService,
		ready,
		close: () => {
			application.dispose();
			maintenanceScheduler.dispose();
			sqlite.close();
		},
	};
}

export type NodeCoordinatorRuntime = ReturnType<
	typeof createNodeCoordinatorRuntime
>;
