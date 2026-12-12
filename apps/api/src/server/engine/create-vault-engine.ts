import type { EngineRuntime } from "./application/ports/runtime";
import { systemRuntime } from "./adapters/runtime";
import type { SyncAccessSnapshot, VerifiedVaultAccess } from "./domain/access/decisions";
import { CoordinatorSyncAccessService } from "./application/access/sync-access-service";
import { createOperations, type OperationConfig } from "./operations";
import type { SyncTokenVerifier } from "./application/ports/token-verifier";
import type { VaultSyncStatusWriter } from "./application/ports/health-store";
import { CoordinatorHealthStore, type CoordinatorSocketCounter } from "./adapters/sqlite/health-store";
import type { CoordinatorStorageHandle } from "./adapters/sqlite/storage-handle";
import { SqliteSyncAccessStore } from "./adapters/sqlite/sync-access-store";
import { SqliteCoordinatorUnitOfWork } from "./adapters/sqlite/unit-of-work";
import type { SocketSession } from "./application/ports/session";

export type VaultEngineDependencies = OperationConfig & {
	runtime?: EngineRuntime;
	storageHandle: CoordinatorStorageHandle;
	socketCounter: CoordinatorSocketCounter;
	statusWriter: VaultSyncStatusWriter;
	readAccess: (vaultId: string) => Promise<SyncAccessSnapshot>;
	createVerifier: (requireAccess: (access: VerifiedVaultAccess) => void) => SyncTokenVerifier;
	tokenLifetimeMs: number;
};

export function createVaultEngine(deps: VaultEngineDependencies) {
	const runtime = deps.runtime ?? systemRuntime;
	const unitOfWork = new SqliteCoordinatorUnitOfWork(deps.storageHandle);
	const { state: cursorStore } = unitOfWork.stores;
	const healthStore = new CoordinatorHealthStore(deps.storageHandle, deps.socketCounter);
	const syncAccess = new CoordinatorSyncAccessService(
		runtime.now,
		new SqliteSyncAccessStore(deps.storageHandle),
		deps.socketGateway,
		deps.readAccess,
		deps.tokenLifetimeMs,
		() => cursorStore.readSyncPause() !== null,
	);
	const syncTokenService = deps.createVerifier((access) => syncAccess.require(access));
	const requireSessionAccess = (session: Pick<SocketSession, "userId" | "vaultId" | "accessVersion">) =>
		syncAccess.require({
			vaultId: session.vaultId,
			userId: session.userId,
			accessVersion: session.accessVersion ?? 1,
		});
	return {
		...createOperations({ ...deps, runtime, unitOfWork, healthStore, syncTokenService, requireSessionAccess }),
		access: {
			authorizeSyncAccess: async (input: VerifiedVaultAccess) => syncAccess.authorizeVerified(input),
			refreshSharing: (vaultId: string) => syncAccess.refresh(vaultId),
			authorize: syncTokenService.verifySyncToken.bind(syncTokenService),
		},
	};
}
