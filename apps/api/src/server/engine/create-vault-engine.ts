import type { SyncAccessSnapshot, VerifiedVaultAccess } from "./access/decisions";
import { CoordinatorSyncAccessService } from "./access/sync-access-service";
import { bindCoordinatorApi } from "./bind-coordinator-api";
import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./blob/blob-gc-policy";
import { BlobGcService } from "./blob/blob-gc-service";
import { BlobService } from "./blob/blob-service";
import { SocketConnectionService } from "./connection/socket-connection-service";
import { VaultAccessError } from "./errors";
import { EntryService } from "./history/entry-service";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "./maintenance/health-policy";
import { HealthService } from "./maintenance/health-service";
import { MaintenanceService } from "./maintenance/maintenance-service";
import { VaultService } from "./maintenance/vault-service";
import { MutationService } from "./mutation/mutation-service";
import type {
	BlobObjectKeyBuilder,
	BlobObjectRepository,
	CoordinatorStorageLifecycle,
	HealthStateStore,
	InitialVaultLimitReader,
	LocalVaultConnectionStore,
	VaultStateStore,
	MaintenanceRunner,
	MaintenanceScheduler,
	SocketGateway,
	SyncTokenVerifier,
	VaultSyncStatusWriter,
} from "./storage";
import { CoordinatorHealthStore, type CoordinatorSocketCounter } from "./storage/sqlite/health-store";
import type { CoordinatorStorageHandle } from "./storage/sqlite/storage-handle";
import { SqliteSyncAccessStore } from "./storage/sqlite/sync-access-store";
import { SqliteCoordinatorUnitOfWork } from "./storage/sqlite/unit-of-work";
import type { SocketSession, VaultStateLimits } from "./types";

export type VaultEngineDependencies = {
	storage: CoordinatorStorageLifecycle;
	storageHandle: CoordinatorStorageHandle;
	blobStorage: BlobObjectRepository;
	socketGateway: SocketGateway;
	socketCounter: CoordinatorSocketCounter;
	maintenanceScheduler: MaintenanceScheduler & MaintenanceRunner;
	objectKeyBuilder: BlobObjectKeyBuilder;
	statusWriter: VaultSyncStatusWriter;
	readAccess: (vaultId: string) => Promise<SyncAccessSnapshot>;
	canApplyPolicy: (vaultId: string) => Promise<boolean>;
	initialLimits: InitialVaultLimitReader;
	createVerifier: (requireAccess: (access: VerifiedVaultAccess) => void) => SyncTokenVerifier;
	tokenLifetimeMs: number;
	configuredLimits?: VaultStateLimits;
	blobGracePeriodMs?: number;
	cursorActiveTtlMs?: number;
};

export type VaultControl = {
	cursorStore: Pick<VaultStateStore, "currentCursor" | "readVaultLimits">;
	healthStore: Pick<HealthStateStore, "readStorageStatus">;
	healthService: Pick<HealthService, "scheduleSummaryFlush">;
	connections: Pick<LocalVaultConnectionStore, "recordLocalVaultConnection">;
	requireSessionAccess: (session: SocketSession) => void;
};

export function createVaultEngine(deps: VaultEngineDependencies) {
	const blobGracePeriodMs =
		deps.blobGracePeriodMs ?? DEFAULT_BLOB_GRACE_PERIOD_MS;
	const cursorActiveTtlMs =
		deps.cursorActiveTtlMs ?? DEFAULT_CURSOR_ACTIVE_TTL_MS;
	const unitOfWork = new SqliteCoordinatorUnitOfWork(deps.storageHandle);
	const { state: cursorStore, connections } = unitOfWork.stores;
	const healthStore = new CoordinatorHealthStore(
		deps.storageHandle,
		deps.socketCounter,
	);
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
	const objectKeyBuilder = deps.objectKeyBuilder;
	const healthService = new HealthService(
		healthStore,
		deps.statusWriter,
		cursorActiveTtlMs,
		deps.maintenanceScheduler,
		deps.socketGateway,
	);
	const blobGcService = new BlobGcService(
		cursorStore,
		unitOfWork,
		deps.blobStorage,
		objectKeyBuilder,
		deps.maintenanceScheduler,
		healthService,
		deps.canApplyPolicy,
	);
	const blobService = new BlobService(
		syncTokenService,
		unitOfWork,
		blobGcService,
		deps.socketGateway,
		deps.blobStorage,
		objectKeyBuilder,
		blobGracePeriodMs,
		healthService,
	);
	const mutationService = new MutationService(
		unitOfWork,
		blobGcService,
		cursorStore,
		deps.blobStorage,
		objectKeyBuilder,
		blobGracePeriodMs,
		healthService,
	);
	const entryService = new EntryService(
		unitOfWork,
		mutationService,
		blobGcService,
	);
	const vaultService = new VaultService(
		deps.storage,
		cursorStore,
		healthStore,
		deps.socketGateway,
		deps.blobStorage,
		objectKeyBuilder,
		deps.initialLimits,
		healthService,
		unitOfWork,
		blobGcService,
	);
	const requireSessionAccess = (session: SocketSession) => syncAccess.require({
		vaultId: session.vaultId,
		userId: session.userId,
		accessVersion: session.accessVersion ?? 1,
	});
	const socketConnectionService = new SocketConnectionService(
		syncTokenService,
		vaultService,
		healthService,
		requireSessionAccess,
	);
	const maintenanceService = new MaintenanceService(
		deps.maintenanceScheduler,
		blobGcService,
		healthService,
		vaultService,
	);
	const services = bindCoordinatorApi({
		blobService,
		blobGcService,
		entryService,
		healthService,
		maintenanceService,
		mutationService,
		socketConnectionService,
		vaultService,
	});

	const control: VaultControl = { cursorStore, healthStore, healthService, connections, requireSessionAccess };
	return {
		prepareStoredVault: async (expectedVaultId?: string) => {
			// Node derives the expected ID from the filename. An empty file is valid,
			// but an initialized file must belong to that vault before it can be used.
			if (expectedVaultId !== undefined && !cursorStore.vaultStateExistsFor(expectedVaultId)) return;
			if (deps.configuredLimits) await vaultService.refreshStoredVaultPolicy(deps.configuredLimits);
		},
		authorizeSyncAccess: async (input: VerifiedVaultAccess) =>
			syncAccess.authorizeVerified(input),
		refreshSharing: (vaultId: string) => syncAccess.refresh(vaultId),
		authorize: syncTokenService.verifySyncToken.bind(syncTokenService),
		services,
		socketConnectionService,
		control,
		dispose: () => healthService.dispose(),
	};
}
