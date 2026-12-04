import type { AppDb } from "../db/client";
import type {
	BlobObjectRepository,
	CoordinatorStorageHandle,
	CoordinatorStorageLifecycle,
	MaintenanceRunner,
	MaintenanceScheduler,
	SocketGateway,
	SocketSession,
} from "../engine";
import { createVaultEngine, SyncCoordinatorApplicationError, type CoordinatorSocketCounter } from "../engine";
import { DrizzleSharingStore, SharingAccess } from "../modules/sharing";
import type { SubscriptionPlanPolicy, SubscriptionPolicyReader } from "../modules/subscription";
import {
	CoordinatorControlMessageHandler,
	createCoordinatorApp,
	DEFAULT_SYNC_TOKEN_TTL_SECONDS,
	VaultSyncStatusRepository,
} from "../modules/sync";
import { DrizzleVaultStore } from "../modules/vault";
import { blobObjectKey, blobObjectKeyPrefix } from "../platform/blob/object-key";
import { createSyncTokenFeature } from "./features/create-sync-access-feature";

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
	const vaultOrganizationReader = new DrizzleVaultStore(deps.db);
	const syncStatusRepository = new VaultSyncStatusRepository(deps.db);
	const sharingStore = new DrizzleSharingStore(deps.db);
	const sharingAccess = new SharingAccess(sharingStore, config.policyReader);
	const canApplyPolicy = async (vaultId: string) => !(await sharingAccess.isSuspended(vaultId));
	const engine = createVaultEngine({
		storage: deps.storage,
		storageHandle: deps.storageHandle,
		blobStorage: deps.blobStorage,
		socketGateway: deps.socketGateway,
		socketCounter: deps.socketCounter,
		maintenanceScheduler: deps.maintenanceScheduler,
		objectKeyBuilder: { blobObjectKey, blobObjectKeyPrefix },
		statusWriter: syncStatusRepository,
		configuredLimits: config.configuredLimits,
		blobGracePeriodMs: config.blobGracePeriodMs,
		cursorActiveTtlMs: config.cursorActiveTtlMs,
		canApplyPolicy,
		readAccess: async (vaultId) => {
			const vault = await sharingStore.vault(vaultId);
			if (!vault) throw new Error("Vault not found while refreshing sync access");
			return {
				grants: await sharingStore.accessVersions(vaultId),
				suspended: await sharingAccess.isSuspended(vaultId),
			};
		},
		tokenLifetimeMs: Math.max(
			DEFAULT_SYNC_TOKEN_TTL_SECONDS,
			config.syncTokenTtlSeconds ?? DEFAULT_SYNC_TOKEN_TTL_SECONDS,
		) * 1000,
		createVerifier: (requireAccess) => createSyncTokenFeature({
			syncTokenSecret: config.syncTokenSecret,
			accessVerifier: async (claims) => requireAccess({
				vaultId: claims.vaultId,
				userId: claims.sub,
				accessVersion: claims.accessVersion ?? 1,
			}),
		}).tokenVerifier,
		initialLimits: {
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
	});
	const { cursorStore, healthStore, healthService, connections, requireSessionAccess } = engine.control;
	const { services } = engine;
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
		prepareStoredVault: engine.prepareStoredVault,
		authorizeSyncAccess: engine.authorizeSyncAccess,
		app: createCoordinatorApp({
			services,
			socketHandshake: deps.socketGateway,
			authorize: engine.authorize,
			refreshSharing: engine.refreshSharing,
			canApplyPolicy,
		}),
		services,
		socketMessageHandler,
		socketConnectionService: engine.socketConnectionService,
		dispose: engine.dispose,
	};
}
