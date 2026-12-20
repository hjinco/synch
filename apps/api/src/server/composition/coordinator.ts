import type { AppDb } from "../db/client";
import type {
  BlobObjectRepository,
  CoordinatorStorageHandle,
  CoordinatorStorageLifecycle,
  MaintenanceRunner,
  MaintenanceScheduler,
} from "../engine";
import type { CoordinatorSocketHandshake, SocketGateway } from "../modules/sync";
import {
  createVaultEngine,
  SyncCoordinatorApplicationError,
  type CoordinatorSocketCounter,
} from "../engine";
import { createSharingStore, SharingAccess } from "../modules/sharing";
import type { SubscriptionPlanPolicy, SubscriptionPolicyReader } from "../modules/subscription";
import {
  CoordinatorControlMessageHandler,
  createCoordinatorApp,
  createCoordinatorApi,
  DEFAULT_SYNC_TOKEN_TTL_SECONDS,
  SOCKET_AUTH_SECONDS,
  VaultSyncStatusRepository,
} from "../modules/sync";
import { createVaultStore } from "../modules/vault";
import { blobObjectKey, blobObjectKeyPrefix } from "../platform/blob/object-key";
import { createSyncTokenFeature } from "./sync-access";

export type CoordinatorApplicationDependencies = {
  db: AppDb;
  storage: CoordinatorStorageLifecycle;
  storageHandle: CoordinatorStorageHandle & { databaseBytes(): number };
  blobStorage: BlobObjectRepository;
  socketGateway: SocketGateway;
  socketHandshake: CoordinatorSocketHandshake | null;
  socketCounter: CoordinatorSocketCounter;
  maintenanceScheduler: MaintenanceScheduler & MaintenanceRunner;
};

export type CoordinatorApplicationConfig = {
  policyReader: SubscriptionPolicyReader;
  configuredLimits?: SubscriptionPlanPolicy["limits"];
  syncTokenSecret: string;
  syncTokenTtlSeconds?: number;
  databaseLimitBytes: number;
  blobGracePeriodMs?: number;
  cursorActiveTtlMs?: number;
};

/** Builds the coordinator's platform-neutral stores and service graph. */
export function createCoordinatorApplication(
  deps: CoordinatorApplicationDependencies,
  config: CoordinatorApplicationConfig,
) {
  const vaultOrganizationReader = createVaultStore(deps.db);
  const syncStatusRepository = new VaultSyncStatusRepository(deps.db);
  const sharingStore = createSharingStore(deps.db);
  const sharingAccess = new SharingAccess(sharingStore, config.policyReader);
  const canApplyPolicy = async (vaultId: string) => !(await sharingAccess.isSuspended(vaultId));
  const engine = createVaultEngine({
    storage: deps.storage,
    storageHandle: deps.storageHandle,
    databaseCapacity: {
      limitBytes: config.databaseLimitBytes,
      usedBytes: () => deps.storageHandle.databaseBytes(),
    },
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
      if (!vault) return { grants: [], suspended: false, deleted: true };
      return {
        grants: await sharingStore.accessVersions(vaultId),
        suspended: await sharingAccess.isSuspended(vaultId),
      };
    },
    // Keep blocks through the longest outstanding socket, including queued operations.
    authorizationLifetimeMs:
      Math.max(SOCKET_AUTH_SECONDS, config.syncTokenTtlSeconds ?? DEFAULT_SYNC_TOKEN_TTL_SECONDS) *
      1000,
    createVerifier: (requireAccess) =>
      createSyncTokenFeature({
        syncTokenSecret: config.syncTokenSecret,
        accessVerifier: async (claims) =>
          requireAccess({
            vaultId: claims.vaultId,
            userId: claims.sub,
            accessVersion: claims.accessVersion ?? 1,
          }),
      }).tokenVerifier,
    initialLimits: {
      readInitialVaultLimits: async (vaultId) => {
        const organizationId = await vaultOrganizationReader.readVaultOrganizationId(vaultId);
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
  const services = createCoordinatorApi(engine);
  const socketMessageHandler = new CoordinatorControlMessageHandler(deps.socketGateway, services);

  return {
    prepareStoredVault: engine.prepareStoredVault,
    authorizeSyncAccess: engine.access.authorizeSyncAccess,
    app: createCoordinatorApp({
      transfers: engine,
      services,
      socketHandshake: deps.socketHandshake,
      authorize: engine.access.authorize,
      refreshSharing: engine.access.refreshSharing,
      canApplyFullPolicy: canApplyPolicy,
    }),
    services,
    socketMessageHandler,
    stopMaintenance: engine.stopMaintenance,
    dispose: engine.dispose,
  };
}
