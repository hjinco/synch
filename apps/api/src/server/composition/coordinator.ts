import type { SocketSession } from "../features/sync-coordinator/application/dto/types";
import { SharingError } from "../features/sharing/application/types";
import { DrizzleSharingStore } from "../features/sharing/adapters/drizzle-sharing-store";
import { SharingAccess } from "../features/sharing/application/access";
import { CoordinatorSyncAccessService, type VerifiedVaultAccess } from "../features/sync-coordinator/application/services/sync-access-service";
import { SqliteSyncAccessStore } from "../features/sync-coordinator/adapters/outbound/sqlite/sync-access-store";
import { DEFAULT_SYNC_TOKEN_TTL_SECONDS } from "../features/sync-access/domain/token-policy";
import { SqliteCoordinatorUnitOfWork } from "../features/sync-coordinator/adapters/outbound/sqlite/unit-of-work";
import { DrizzleVaultStore } from "../features/vault/adapters/outbound/drizzle-vault-store";
import { createSyncTokenFeature } from "./features/create-sync-access-feature";
import {
	blobObjectKey,
	blobObjectKeyPrefix,
} from "../platform/blob/object-key";
import type { AppDb } from "../db/client";
import type { SubscriptionPlanPolicy, SubscriptionPolicyReader } from "../features/subscription/application";
import { SyncCoordinatorApplicationError } from "../features/sync-coordinator/application/errors/coordinator-errors";
import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "../features/sync-coordinator/domain/blob-gc-policy";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "../features/sync-coordinator/domain/health-policy";
import { MaintenanceService } from "../features/sync-coordinator/application/services/maintenance-service";
import type {
	MaintenanceRunner,
	MaintenanceScheduler,
} from "../features/sync-coordinator/application/ports/outbound";
import type {
	BlobObjectRepository,
	CoordinatorStorageLifecycle,
	SocketGateway,
} from "../features/sync-coordinator/application/ports/outbound";
import { createCoordinatorApp } from "../features/sync-coordinator/adapters/inbound/http/routes";
import { bindCoordinatorApi } from "../features/sync-coordinator/application/services/bind-coordinator-api";
import { BlobService } from "../features/sync-coordinator/application/services/blob-service";
import { BlobGcService } from "../features/sync-coordinator/application/services/blob-gc-service";
import { EntryService } from "../features/sync-coordinator/application/services/entry-service";
import { HealthService } from "../features/sync-coordinator/application/services/health-service";
import { MutationService } from "../features/sync-coordinator/application/services/mutation-service";
import { CoordinatorControlMessageHandler } from "../features/sync-coordinator/adapters/inbound/websocket/control-message-handler";
import { SocketConnectionService } from "../features/sync-coordinator/application/services/socket-connection-service";
import {
	CoordinatorHealthStore,
	type CoordinatorSocketCounter,
} from "../features/sync-coordinator/adapters/outbound/sqlite/health-store";
import type { CoordinatorStorageHandle } from "../features/sync-coordinator/adapters/outbound/sqlite/storage-handle";
import { VaultService } from "../features/sync-coordinator/application/services/vault-service";
import { VaultSyncStatusRepository } from "../features/sync-coordinator/adapters/outbound/health-persistence/status-repository";

export type CoordinatorApplicationDependencies = {
	db: AppDb;
	storage: CoordinatorStorageLifecycle;
	storageHandle: CoordinatorStorageHandle;
	blobStorage: BlobObjectRepository;
	socketGateway: SocketGateway & {
		openSocket(
			request: Request,
			session: SocketSession,
		): Promise<Response>;
	};
	socketCounter: CoordinatorSocketCounter;
	maintenanceScheduler: MaintenanceScheduler & MaintenanceRunner;
};

export type CoordinatorApplicationConfig = {
	policyReader: SubscriptionPolicyReader;
	configuredLimits?: SubscriptionPlanPolicy["limits"];
	syncTokenSecret: string;
	syncTokenTtlSeconds?: number;
	blobGracePeriodMs?: number;
	cursorActiveTtlMs?: number;
};

/** Builds the coordinator's platform-neutral stores and service graph. */
export function createCoordinatorApplication(
	deps: CoordinatorApplicationDependencies,
	config: CoordinatorApplicationConfig,
) {
	const blobGracePeriodMs =
		config.blobGracePeriodMs ?? DEFAULT_BLOB_GRACE_PERIOD_MS;
	const cursorActiveTtlMs =
		config.cursorActiveTtlMs ?? DEFAULT_CURSOR_ACTIVE_TTL_MS;
	const unitOfWork = new SqliteCoordinatorUnitOfWork(deps.storageHandle);
	const { state: cursorStore, connections } = unitOfWork.stores;
	const healthStore = new CoordinatorHealthStore(
		deps.storageHandle,
		deps.socketCounter,
	);
	const vaultOrganizationReader = new DrizzleVaultStore(deps.db);
	const syncStatusRepository = new VaultSyncStatusRepository(deps.db);
	const sharingStore = new DrizzleSharingStore(deps.db);
	const sharingAccess = new SharingAccess(sharingStore, config.policyReader);
	const syncAccess = new CoordinatorSyncAccessService(
		new SqliteSyncAccessStore(deps.storageHandle),
		deps.socketGateway,
		async (vaultId) => {
			const vault = await sharingStore.vault(vaultId);
			if (!vault) throw new Error("Vault not found while refreshing sync access");
			return {
				grants: await sharingStore.accessVersions(vaultId),
				suspended: await sharingAccess.isSuspended(vaultId),
			};
		},
		Math.max(
			DEFAULT_SYNC_TOKEN_TTL_SECONDS,
			config.syncTokenTtlSeconds ?? DEFAULT_SYNC_TOKEN_TTL_SECONDS,
		) * 1000,
		() => {
			if (cursorStore.readSyncPause()) {
				throw new SharingError(503, "sync_paused", "vault sync is temporarily paused for repair");
			}
		},
	);
	const { tokenVerifier: syncTokenService } = createSyncTokenFeature({
		syncTokenSecret: config.syncTokenSecret,
		accessVerifier: async (claims) => syncAccess.require({
			vaultId: claims.vaultId,
			userId: claims.sub,
			accessVersion: claims.accessVersion ?? 1,
		}),
	});
	const objectKeyBuilder = { blobObjectKey, blobObjectKeyPrefix };
	const healthService = new HealthService(
		healthStore,
		syncStatusRepository,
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
		async (vaultId) => !(await sharingAccess.isSuspended(vaultId)),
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
		{
			readInitialVaultLimits: async (vaultId) => {
				const organizationId =
					await vaultOrganizationReader.readVaultOrganizationId(vaultId);
				if (!organizationId) {
					throw new SyncCoordinatorApplicationError("not_found", {
						message: "vault not found",
					});
				}

				const policy = await config.policyReader.readOrganizationPolicy(organizationId);
				return policy.limits;
			},
		},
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
	const socketMessageHandler = new CoordinatorControlMessageHandler(
		deps.socketGateway,
		cursorStore,
		healthStore,
		services,
		healthService,
		connections,
		requireSessionAccess,
	);

	return {
		prepareStoredVault: async (expectedVaultId?: string) => {
			// Node derives the expected ID from the filename. An empty file is valid,
			// but an initialized file must belong to that vault before it can be used.
			if (expectedVaultId !== undefined && !cursorStore.vaultStateExistsFor(expectedVaultId)) return;
			if (config.configuredLimits) await vaultService.refreshStoredVaultPolicy(config.configuredLimits);
		},
		authorizeSyncAccess: async (input: VerifiedVaultAccess) =>
			syncAccess.authorizeVerified(input),
		app: createCoordinatorApp({
			services,
			socketHandshake: deps.socketGateway,
			authorize: (token, vaultId) =>
				syncTokenService.verifySyncToken(token, vaultId),
			refreshSharing: (vaultId) => syncAccess.refresh(vaultId),
			canApplyPolicy: async (vaultId) =>
				!(await sharingAccess.isSuspended(vaultId)),
		}),
		services,
		socketMessageHandler,
		socketConnectionService,
		dispose: () => healthService.dispose(),
	};
}
