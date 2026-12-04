import type { SyncAccessSnapshot, VerifiedVaultAccess } from "./access/decisions";
import { CoordinatorSyncAccessService } from "./access/sync-access-service";
import { createOperations, type OperationConfig } from "./operations";
import { VaultAccessError } from "./errors";
import type { SyncTokenVerifier } from "./connections/token-verifier";
import type { VaultSyncStatusWriter } from "./storage/health-store";
import { CoordinatorHealthStore, type CoordinatorSocketCounter } from "./storage/sqlite/health-store";
import type { CoordinatorStorageHandle } from "./storage/sqlite/storage-handle";
import { SqliteSyncAccessStore } from "./storage/sqlite/sync-access-store";
import { SqliteCoordinatorUnitOfWork } from "./storage/sqlite/unit-of-work";
import type { SocketSession } from "./connections/session";

export type VaultEngineDependencies = OperationConfig & {
	storageHandle: CoordinatorStorageHandle;
	socketCounter: CoordinatorSocketCounter;
	statusWriter: VaultSyncStatusWriter;
	readAccess: (vaultId: string) => Promise<SyncAccessSnapshot>;
	createVerifier: (requireAccess: (access: VerifiedVaultAccess) => void) => SyncTokenVerifier;
	tokenLifetimeMs: number;
};

export function createVaultEngine(deps: VaultEngineDependencies) {
	const unitOfWork = new SqliteCoordinatorUnitOfWork(deps.storageHandle);
	const { state: cursorStore } = unitOfWork.stores;
	const healthStore = new CoordinatorHealthStore(deps.storageHandle, deps.socketCounter);
	const syncAccess = new CoordinatorSyncAccessService(
		new SqliteSyncAccessStore(deps.storageHandle),
		deps.socketGateway,
		deps.readAccess,
		deps.tokenLifetimeMs,
		() => {
			if (cursorStore.readSyncPause()) {
				throw new VaultAccessError(503, "sync_paused", "vault sync is temporarily paused for repair");
			}
		},
	);
	const syncTokenService = deps.createVerifier((access) => syncAccess.require(access));
	const requireSessionAccess = (session: SocketSession) =>
		syncAccess.require({
			vaultId: session.vaultId,
			userId: session.userId,
			accessVersion: session.accessVersion ?? 1,
		});
	return {
		...createOperations({ ...deps, unitOfWork, healthStore, syncTokenService, requireSessionAccess }),
		access: {
			authorizeSyncAccess: async (input: VerifiedVaultAccess) => syncAccess.authorizeVerified(input),
			refreshSharing: (vaultId: string) => syncAccess.refresh(vaultId),
			authorize: syncTokenService.verifySyncToken.bind(syncTokenService),
		},
	};
}
