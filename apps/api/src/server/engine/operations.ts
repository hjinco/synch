import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./blobs/gc-policy";
import { createBlobGc } from "./blobs/gc";
import { createBlobOperations } from "./blobs/uploads";
import { SocketConnectionService } from "./connections/socket-connection-service";
import { hello } from "./connections/hello";
import { createQueries } from "./entries/queries";
import { restoreEntries } from "./entries/restore";
import { purgeEntries } from "./entries/purge";
import type { Mutation, PurgeInput, RestoreInput } from "./entries/types";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "./maintenance/health-policy";
import { HealthService } from "./maintenance/health-service";
import { MaintenanceService } from "./maintenance/maintenance-service";
import { VaultService } from "./maintenance/vault-service";
import { createCommit } from "./entries/commit";
import type {
	BlobObjectKeyBuilder,
	BlobObjectRepository,
	CoordinatorStorageLifecycle,
	InitialVaultLimitReader,
	MaintenanceRunner,
	MaintenanceScheduler,
} from "./storage";
import type { VaultStateLimits } from "./vault/state";
import type { VaultConnections } from "./connections/session";
import type {
	CoordinatorUnitOfWork,
	HealthStateStore,
	SyncTokenVerifier,
	VaultSyncStatusWriter,
} from "./storage";
import type { SocketSession } from "./connections/session";

export type OperationConfig = {
	storage: CoordinatorStorageLifecycle;
	blobStorage: BlobObjectRepository;
	socketGateway: VaultConnections;
	maintenanceScheduler: MaintenanceScheduler & MaintenanceRunner;
	objectKeyBuilder: BlobObjectKeyBuilder;
	canApplyPolicy: (vaultId: string) => Promise<boolean>;
	initialLimits: InitialVaultLimitReader;
	configuredLimits?: VaultStateLimits;
	blobGracePeriodMs?: number;
	cursorActiveTtlMs?: number;
};

type Dependencies = OperationConfig & {
	unitOfWork: CoordinatorUnitOfWork;
	healthStore: HealthStateStore;
	statusWriter: VaultSyncStatusWriter | null;
	syncTokenService: SyncTokenVerifier;
	requireSessionAccess: (session: SocketSession) => void;
	storageStatusBroadcastDelayMs?: number;
};

export type VaultOperations = ReturnType<typeof createOperations>;

export function createOperations(deps: Dependencies) {
	const { unitOfWork, healthStore, syncTokenService, requireSessionAccess } = deps;
	const { state: cursorStore, connections } = unitOfWork.stores;
	const blobGracePeriodMs = deps.blobGracePeriodMs ?? DEFAULT_BLOB_GRACE_PERIOD_MS;
	const cursorActiveTtlMs = deps.cursorActiveTtlMs ?? DEFAULT_CURSOR_ACTIVE_TTL_MS;
	const objectKeyBuilder = deps.objectKeyBuilder;
	const healthService = new HealthService(
		healthStore,
		deps.statusWriter,
		cursorActiveTtlMs,
		deps.maintenanceScheduler,
		deps.socketGateway,
		deps.storageStatusBroadcastDelayMs,
	);
	const gc = createBlobGc({
		unitOfWork,
		blobStorage: deps.blobStorage,
		objectKeyBuilder,
		maintenanceScheduler: deps.maintenanceScheduler,
		healthService,
		mayCollect: deps.canApplyPolicy,
	});
	const blobs = createBlobOperations({
		syncTokenService,
		unitOfWork,
		gc,
		socketService: deps.socketGateway,
		blobRepository: deps.blobStorage,
		objectKeyBuilder,
		blobGracePeriodMs,
		healthService,
	});
	const commit = createCommit({
		unitOfWork,
		blobExists: (vaultId, blobId) =>
			deps.blobStorage.exists(objectKeyBuilder.blobObjectKey(vaultId, blobId)),
		blobGracePeriodMs,
		scheduleGc: gc.scheduleNext,
		scheduleSummaryFlush: () => healthService.scheduleSummaryFlush(),
	});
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
		gc,
	);
	const socketConnectionService = new SocketConnectionService(
		syncTokenService,
		vaultService,
		healthService,
		requireSessionAccess,
	);
	const maintenanceService = new MaintenanceService(
		deps.maintenanceScheduler,
		gc,
		healthService,
		vaultService,
	);
	return {
		prepareStoredVault: async (expectedVaultId?: string) => {
			// Node derives the expected ID from the filename. An empty file is valid,
			// but an initialized file must belong to that vault before it can be used.
			if (expectedVaultId !== undefined && !cursorStore.vaultStateExistsFor(expectedVaultId)) return;
			if (deps.configuredLimits) await vaultService.refreshStoredVaultPolicy(deps.configuredLimits);
		},
		entries: {
			...createQueries(unitOfWork.stores),
			commit: (session: SocketSession, input: { mutations: Mutation[] }) => commit(session, input),
			restore: (session: SocketSession, input: { restores: RestoreInput[] }) =>
				restoreEntries(unitOfWork.stores, commit, session, input),
			purge: (session: SocketSession, input: PurgeInput) =>
				purgeEntries(unitOfWork, gc.collectPurgedBlobs, session, input),
		},
		blobs: { ...blobs, runGc: gc.runGc },
		vault: {
			setSyncPause: vaultService.setSyncPause.bind(vaultService),
			readSyncPause: vaultService.readSyncPause.bind(vaultService),
			repair: vaultService.repairSyncState.bind(vaultService),
			applyPolicy: vaultService.applyVaultPolicy.bind(vaultService),
			purge: vaultService.purgeVault.bind(vaultService),
			storageStatus: () => healthStore.readStorageStatus(),
		},
		connections: {
			requireAccess: requireSessionAccess,
			prepare: socketConnectionService.prepareSocketSession.bind(socketConnectionService),
			assertSessionAccess: socketConnectionService.assertSessionAccess.bind(socketConnectionService),
			opened: socketConnectionService.completeSocketOpen.bind(socketConnectionService),
			hello: (session: SocketSession, cursor: number) =>
				hello({ state: cursorStore, connections, healthStore, healthService }, session, cursor),
			detach: vaultService.detachLocalVault.bind(vaultService),
			closed: async () => {
				if (!vaultService.isPurged()) await healthService.scheduleSummaryFlush();
			},
		},
		maintenance: {
			run: maintenanceService.handleAlarm.bind(maintenanceService),
			flushSummary: healthService.flushSummary.bind(healthService),
		},
		dispose: () => healthService.dispose(),
	};
}
