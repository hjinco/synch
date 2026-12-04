import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./blob/blob-gc-policy";
import { BlobGcService } from "./blob/blob-gc-service";
import { BlobService } from "./blob/blob-service";
import { SocketConnectionService } from "./connections/socket-connection-service";
import { hello } from "./connections/hello";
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
	const entryService = new EntryService(unitOfWork, mutationService, blobGcService);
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
	return {
		prepareStoredVault: async (expectedVaultId?: string) => {
			// Node derives the expected ID from the filename. An empty file is valid,
			// but an initialized file must belong to that vault before it can be used.
			if (expectedVaultId !== undefined && !cursorStore.vaultStateExistsFor(expectedVaultId)) return;
			if (deps.configuredLimits) await vaultService.refreshStoredVaultPolicy(deps.configuredLimits);
		},
		entries: {
			commit: (session: SocketSession, input: Parameters<MutationService["commitMutations"]>[1]) =>
				mutationService.commitMutations(session, input),
			restore: entryService.restoreEntryVersions.bind(entryService),
			purge: entryService.purgeDeletedEntries.bind(entryService),
			listStates: entryService.listEntryStates.bind(entryService),
			listVersions: entryService.listEntryVersions.bind(entryService),
			listDeleted: entryService.listDeletedEntries.bind(entryService),
		},
		blobs: {
			stage: blobService.stageBlob.bind(blobService),
			abort: blobService.abortStagedBlob.bind(blobService),
			delete: blobService.deleteBlob.bind(blobService),
			runGc: blobGcService.runGc.bind(blobGcService),
		},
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
