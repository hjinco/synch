import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./blobs/gc-policy";
import { createBlobGc } from "./blobs/gc";
import { createBlobOperations } from "./blobs/uploads";
import { createConnections } from "./connections/operations";
import { createQueries } from "./entries/queries";
import { restoreEntries } from "./entries/restore";
import { purgeEntries } from "./entries/purge";
import type { EntryAuthor, Mutation, PurgeInput, RestoreInput } from "./entries/types";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "./maintenance/health-policy";
import { HealthService } from "./maintenance/health-service";
import { runMaintenance } from "./maintenance/jobs";
import { createLifecycle, type InitialVaultLimitReader } from "./vault/lifecycle";
import { createLimitControls } from "./vault/limits";
import { createPauseControls } from "./vault/pause";
import { repairSyncState } from "./vault/repair";
import { createCommit } from "./entries/commit";
import type { BlobObjectKeyBuilder, BlobObjectRepository } from "./blobs/objects";
import type { CoordinatorStorageLifecycle } from "./vault/storage";
import type { MaintenanceRunner, MaintenanceScheduler } from "./maintenance/scheduler";
import type { VaultStateLimits } from "./vault/state";
import type { SocketSession, VaultConnections } from "./connections/session";
import type { CoordinatorUnitOfWork } from "./storage/unit-of-work";
import type { HealthStateStore, VaultSyncStatusWriter } from "./storage/health-store";
import type { SyncTokenVerifier } from "./connections/token-verifier";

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
	const { state, connections } = unitOfWork.stores;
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
	const scheduleSummaryFlush = () => healthService.scheduleSummaryFlush();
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
		ensureMaintenanceArmed: () => deps.maintenanceScheduler.ensureArmed(),
	});
	const limits = createLimitControls({
		state,
		healthStore,
		sockets: deps.socketGateway,
		scheduleSummaryFlush,
	});
	const lifecycle = createLifecycle({
		state,
		initialLimits: deps.initialLimits,
		configuredLimits: deps.configuredLimits,
		refreshStoredVaultPolicy: limits.refreshStoredVaultPolicy,
		sockets: deps.socketGateway,
		deleteObjects: (id) => deps.blobStorage.deleteByPrefix(objectKeyBuilder.blobObjectKeyPrefix(id)),
		purgeState: () => deps.storage.purgeVaultState(),
	});
	const repairDependencies = {
		unitOfWork,
		gc,
		deleteObject: (id: string, blob: string) =>
			deps.blobStorage.delete(objectKeyBuilder.blobObjectKey(id, blob)),
	};
	return {
		prepareStoredVault: lifecycle.prepareStoredVault,
		entries: {
			...createQueries(unitOfWork.stores),
			commit: (author: EntryAuthor, input: { mutations: Mutation[] }) => commit(author, input),
			restore: (author: EntryAuthor, input: { restores: RestoreInput[] }) =>
				restoreEntries(unitOfWork.stores, commit, author, input),
			purge: (vaultId: string, input: PurgeInput) =>
				purgeEntries(unitOfWork, gc.collectPurgedBlobs, vaultId, input),
		},
		blobs: { ...blobs, runGc: gc.runGc },
		vault: {
			...createPauseControls(state, deps.socketGateway),
			repair: (id: string) => repairSyncState(repairDependencies, id),
			applyPolicy: limits.applyVaultPolicy,
			purge: lifecycle.purge,
			storageStatus: () => healthStore.readStorageStatus(),
		},
		connections: createConnections({
			state,
			connections,
			healthStore,
			healthService,
			verifier: syncTokenService,
			lifecycle,
			requireAccess: requireSessionAccess,
		}),
		maintenance: {
			run: async () => {
				if (!lifecycle.isPurged()) await runMaintenance(deps.maintenanceScheduler, gc, healthService);
			},
			flushSummary: healthService.flushSummary.bind(healthService),
		},
		dispose: () => healthService.dispose(),
	};
}
