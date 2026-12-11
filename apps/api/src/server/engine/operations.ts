import { BlobOperationLocks } from "./application/blobs/operation-locks";
import { createStorageStatusBroadcast } from "./application/maintenance/storage-status-broadcast";
import type { EngineRuntime } from "./application/ports/runtime";
import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./domain/blobs/gc-policy";
import { createBlobGc } from "./application/blobs/gc";
import { createBlobOperations } from "./application/blobs/uploads";
import { createConnections } from "./application/connections/operations";
import { createQueries } from "./application/entries/queries";
import { restoreEntries } from "./application/entries/restore";
import { purgeEntries } from "./application/entries/purge";
import type { EntryAuthor, Mutation, PurgeInput, RestoreInput } from "./domain/replication/types";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "./domain/vault-health/health-policy";
import { HealthService } from "./application/maintenance/health-service";
import { runMaintenance } from "./application/maintenance/jobs";
import { createLifecycle, type InitialVaultLimitReader } from "./application/vault/lifecycle";
import { createLimitControls } from "./application/vault/limits";
import { createPauseControls } from "./application/vault/pause";
import { repairSyncState } from "./application/vault/repair";
import { createCommit } from "./application/entries/commit";
import type { BlobObjectKeyBuilder, BlobObjectRepository } from "./application/ports/blob-objects";
import type { CoordinatorStorageLifecycle } from "./application/ports/storage-lifecycle";
import type { MaintenanceRunner, MaintenanceScheduler } from "./application/ports/maintenance";
import type { VaultStateLimits } from "./domain/vault-health/state";
import type { SocketSession, VaultConnections } from "./application/ports/session";
import type { CoordinatorUnitOfWork } from "./application/ports/unit-of-work";
import type { HealthStateStore, VaultSyncStatusWriter } from "./application/ports/health-store";
import type { SyncTokenVerifier } from "./application/ports/token-verifier";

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
	runtime: EngineRuntime;
	unitOfWork: CoordinatorUnitOfWork;
	healthStore: HealthStateStore;
	statusWriter: VaultSyncStatusWriter | null;
	syncTokenService: SyncTokenVerifier;
	requireSessionAccess: (session: SocketSession) => void;
	storageStatusBroadcastDelayMs?: number;
};

export type VaultOperations = ReturnType<typeof createOperations>;

export function createOperations(deps: Dependencies) {
	const { runtime, unitOfWork, healthStore, syncTokenService, requireSessionAccess } = deps;
	const { state, connections } = unitOfWork.stores;
	const blobGracePeriodMs = deps.blobGracePeriodMs ?? DEFAULT_BLOB_GRACE_PERIOD_MS;
	const cursorActiveTtlMs = deps.cursorActiveTtlMs ?? DEFAULT_CURSOR_ACTIVE_TTL_MS;
	const objectKeyBuilder = deps.objectKeyBuilder;
	const healthService = new HealthService(
		runtime.now,
		healthStore,
		deps.statusWriter,
		cursorActiveTtlMs,
		deps.maintenanceScheduler,
	);
	const broadcasts = createStorageStatusBroadcast(
		runtime,
		() => healthStore.readStorageStatus(),
		(update) => deps.socketGateway.broadcastStorageStatus(update),
		deps.storageStatusBroadcastDelayMs,
	);
	const scheduleSummaryFlush = (now?: number) => healthService.scheduleSummaryFlush(now);
	const blobHealth = { scheduleSummaryFlush, notifyStorageStatusChanged: broadcasts.notifyStorageStatusChanged };
	const blobLocks = new BlobOperationLocks();
	const gc = createBlobGc({
		blobLocks,
		now: runtime.now,
		reportError: runtime.reportError,
		unitOfWork,
		blobStorage: deps.blobStorage,
		objectKeyBuilder,
		maintenanceScheduler: deps.maintenanceScheduler,
		healthService: blobHealth,
		mayCollect: deps.canApplyPolicy,
	});
	const blobs = createBlobOperations({
		blobLocks,
		now: runtime.now,
		syncTokenService,
		unitOfWork,
		gc,
		socketService: deps.socketGateway,
		blobRepository: deps.blobStorage,
		objectKeyBuilder,
		blobGracePeriodMs,
		healthService: blobHealth,
	});
	const commit = createCommit({
		blobLocks,
		unitOfWork,
		blobExists: (vaultId, blobId) =>
			deps.blobStorage.exists(objectKeyBuilder.blobObjectKey(vaultId, blobId)),
		now: runtime.now,
		newId: runtime.newId,
		reportError: runtime.reportError,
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
		blobLocks,
		now: runtime.now,
		reportError: runtime.reportError,
		unitOfWork,
		gc,
		deleteObject: (id: string, blob: string) =>
			deps.blobStorage.delete(objectKeyBuilder.blobObjectKey(id, blob)),
	};
	return {
		prepareStoredVault: lifecycle.prepareStoredVault,
		entries: {
			...createQueries(runtime.now, unitOfWork.stores),
			commit: (author: EntryAuthor, input: { mutations: Mutation[] }) => commit(author, input),
			restore: (author: EntryAuthor, input: { restores: RestoreInput[] }) =>
				restoreEntries(unitOfWork.stores, commit, author, input, runtime.now(), runtime.newId),
			purge: (vaultId: string, input: PurgeInput) =>
				purgeEntries(unitOfWork, gc.collectPurgedBlobs, vaultId, input, runtime.now()),
		},
		blobs: { ...blobs, runGc: gc.runGc },
		vault: {
			...createPauseControls(runtime, state, deps.socketGateway),
			repair: (id: string) => repairSyncState(repairDependencies, id),
			applyPolicy: limits.applyVaultPolicy,
			purge: lifecycle.purge,
			storageStatus: () => healthStore.readStorageStatus(),
		},
		connections: createConnections({
			now: runtime.now,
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
				if (!lifecycle.isPurged()) await runMaintenance(deps.maintenanceScheduler, gc, healthService, runtime.now());
			},
			flushSummary: healthService.flushSummary.bind(healthService),
		},
		dispose: broadcasts.dispose,
	};
}
