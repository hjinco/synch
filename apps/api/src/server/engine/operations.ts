import { requireVaultSession } from "./application/access/vault-session";
import { createMetadataBudget, type DatabaseCapacity } from "./application/vault/metadata-budget";
import { createDownloads } from "./application/downloads/operations";
import { SyncCoordinatorApplicationError } from "./application/errors";
import { VaultActivity } from "./application/vault/activity";
import { BlobOperationLocks } from "./application/blobs/operation-locks";
import { createStorageStatusBroadcast } from "./application/maintenance/storage-status-broadcast";
import type { EngineRuntime } from "./application/ports/runtime";
import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./domain/blobs/lifecycle";
import { createBlobDeletion } from "./application/blobs/deletion";
import { createBlobGc } from "./application/blobs/gc";
import { createBlobOperations } from "./application/blobs/uploads";
import { PendingPublications } from "./application/transfers/publications";
import { TransferAdmissions } from "./application/transfers/admission";
import { createUploadSessions } from "./application/transfers/operations";
import { createConnections } from "./application/connections/operations";
import { createQueries } from "./application/entries/queries";
import { restoreEntries } from "./application/entries/restore";
import { purgeEntries } from "./application/entries/purge";
import type { Mutation, PurgeInput, RestoreInput } from "./domain/replication/types";
import { DEFAULT_CURSOR_ACTIVE_TTL_MS } from "./domain/vault-health/health-policy";
import { HealthService } from "./application/maintenance/health-service";
import { runMaintenance } from "./application/maintenance/jobs";
import { createLifecycle, type InitialVaultLimitReader } from "./application/vault/lifecycle";
import { createLimitControls } from "./application/vault/limits";
import { createPauseControls } from "./application/vault/pause";
import { createSyncRepair } from "./application/vault/repair";
import { createV3Commit } from "./application/entries/commit-v3";
import { createCommit } from "./application/entries/commit";
import type { BlobObjectKeyBuilder, BlobObjectRepository } from "./application/ports/blob-objects";
import type { CoordinatorStorageLifecycle } from "./application/ports/storage-lifecycle";
import type { MaintenanceRunner, MaintenanceScheduler } from "./application/ports/maintenance";
import type { VaultStateLimits } from "./domain/vault-health/state";
import type { EntrySession, VaultConnections } from "./application/ports/session";
import type { CoordinatorUnitOfWork } from "./application/ports/unit-of-work";
import type { HealthStateStore, VaultSyncStatusWriter } from "./application/ports/health-store";
import type { SyncTokenVerifier } from "./application/ports/token-verifier";

export type OperationConfig = {
  storage: CoordinatorStorageLifecycle;
  databaseCapacity?: DatabaseCapacity;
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
  requireVaultAccess: (session: EntrySession) => void;
  requireSessionAccess: (session: EntrySession) => void;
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
  const blobHealth = {
    scheduleSummaryFlush,
    notifyStorageStatusChanged: broadcasts.notifyStorageStatusChanged,
  };
  const blobLocks = new BlobOperationLocks();
  const budget = createMetadataBudget(deps.databaseCapacity, runtime.logInfo);
  const activity = new VaultActivity(runtime.now);
  let maintenance: Promise<void> | undefined;
  const admissions = new TransferAdmissions();
  const deletion = createBlobDeletion({
    blobLocks,
    unitOfWork,
    blobStorage: deps.blobStorage,
    objectKeyBuilder,
    onTransfersExpired(expired): void {
      for (const row of expired) {
        if (row.readRootId) admissions.cancel(row, row.transferId, row.readRootId);
        else expireUpload(row, row.transferId);
      }
    },
  });
  const gc = createBlobGc({
    activity,
    runtime,
    deletion,
    stores: unitOfWork.stores,
    maintenanceScheduler: deps.maintenanceScheduler,
    healthService: blobHealth,
    mayCollect: deps.canApplyPolicy,
  });
  const blobs = createBlobOperations({
    activity,
    blobLocks,
    now: runtime.now,
    syncTokenService,
    unitOfWork,
    gc,
    socketService: deps.socketGateway,
    blobGracePeriodMs,
    healthService: blobHealth,
  });
  const publications = new PendingPublications();
  const { recoverWrites, drainWritesForPurge, expireUpload, ...uploads } = createUploadSessions({
    publications,
    admissions,
    activity,
    runtime,
    unitOfWork,
    requireSessionAccess,
    budget,
    gc,
    objectKeyBuilder,
    blobStorage: deps.blobStorage,
    notifyStorageStatusChanged: broadcasts.notifyStorageStatusChanged,
  });
  const { stopDownloads, ...downloads } = createDownloads({
    admissions,
    activity,
    runtime,
    unitOfWork,
    budget,
    requireSessionAccess,
    requireVaultAccess: deps.requireVaultAccess,
    objectKeyBuilder,
    blobStorage: deps.blobStorage,
    wake: gc.wake,
  });
  const commit = createCommit({
    blobLocks,
    unitOfWork,
    requireSessionAccess,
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
    deleteObjects: async (id) => {
      await drainWritesForPurge(id);
      await deps.blobStorage.deleteByPrefix(objectKeyBuilder.blobObjectKeyPrefix(id));
    },
    purgeState: () => deps.storage.purgeVaultState(),
  });
  const repair = createSyncRepair(activity, {
    deletion,
    now: runtime.now,
    reportError: runtime.reportError,
    stores: unitOfWork.stores,
    gc,
  });
  const queries = createQueries(runtime.now, unitOfWork.stores);
  function entryRequest<A, R>(operation: (author: EntrySession, input: A) => R | Promise<R>) {
    return (session: EntrySession, input: A) =>
      activity.run(() => {
        // RPC requests bypass the socket handler, and any entry request
        // can wait behind a vault policy change.
        requireVaultSession(session, state, requireSessionAccess);
        return operation(session, input);
      });
  }
  function query<A, R>(read: (input: A) => R) {
    return entryRequest((_, input: A) => read(input));
  }

  async function stopMaintenance() {
    // Reject queued requests before draining operations that still use storage.
    await Promise.allSettled([activity.close(), stopDownloads(), gc.activePass, maintenance]);
  }

  return {
    prepareStoredVault: lifecycle.prepareStoredVault,
    entries: {
      listStates: query(queries.listStates),
      listDeleted: query(queries.listDeleted),
      listVersions: query(queries.listVersions),
      ...createV3Commit({
        publications,
        budget,
        activity,
        runtime,
        unitOfWork,
        requireSessionAccess,
        wake: gc.wake,
      }),
      commit: entryRequest((author, input: { mutations: Mutation[] }) => commit(author, input)),
      restore: entryRequest((author, input: { restores: RestoreInput[] }) =>
        restoreEntries(unitOfWork.stores, commit, author, input, runtime.now(), runtime.newId),
      ),
      purge: entryRequest((author, input: PurgeInput) =>
        purgeEntries(unitOfWork, gc.wake, author.vaultId, input, runtime.now()),
      ),
    },
    blobs: { ...blobs, runGc: gc.runGc },
    admissions,
    prepareTransfer(token: string | null) {
      return activity.run(async () => {
        const claims = await syncTokenService.verifySyncToken(
          token,
          state.readVaultId() ?? undefined,
        );
        const { vaultId } = claims;
        await lifecycle.ensureVaultState(vaultId);
        const author: EntrySession = {
          vaultId,
          sid: claims.sid,
          userId: claims.sub,
          localVaultId: claims.localVaultId,
          accessVersion: claims.accessVersion,
          authExpiresAt: claims.exp * 1000,
        };
        requireVaultSession(author, state, requireSessionAccess);
        return author;
      }, "during-quota-pause");
    },
    uploads,
    downloads,
    vault: {
      ...createPauseControls(runtime, state, deps.socketGateway),
      repair,
      applyPolicy(
        this: void,
        id: string,
        policy: VaultStateLimits,
        mode: "full" | "storageOnly" = "full",
      ) {
        if (mode === "storageOnly") {
          // Suspended shared vaults keep their history until sharing resumes.
          if (!state.vaultStateExistsFor(id)) return { applied: false };
          return limits.applyVaultPolicy(id, {
            ...state.readVaultLimits(),
            storageLimitBytes: policy.storageLimitBytes,
          });
        }
        lifecycle.acceptInitialPolicy(id, policy);
        return limits.applyVaultPolicy(id, policy);
      },
      purge: async (id: string) => {
        const stored = state.readVaultId();
        if (stored !== null && stored !== id)
          throw new SyncCoordinatorApplicationError("vault_mismatch");
        await stopMaintenance();
        await lifecycle.purge(id);
      },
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
      scheduler: deps.maintenanceScheduler,
    }),
    maintenance: {
      run: async () => {
        if (activity.isClosed || lifecycle.isPurged()) return;
        maintenance ??= runMaintenance(
          deps.maintenanceScheduler,
          gc,
          healthService,
          deps.socketGateway,
          runtime.now(),
          recoverWrites,
        ).finally(() => {
          maintenance = undefined;
        });
        await maintenance;
      },
      flushSummary: healthService.flushSummary.bind(healthService),
    },
    stopMaintenance,
    dispose: broadcasts.dispose,
  };
}
