import { GC_QUIET_MS } from "../../src/server/engine/domain/blobs/gc-policy";
import { blobObjectKey, blobObjectKeyPrefix } from "../../src/server/platform/blob/object-key";
import { testId } from "./uuid";
import { onTestFinished, vi } from "vitest";
import {
  createVaultEngine,
  PersistentMaintenanceScheduler,
  type MaintenanceAlarm,
  type VaultEngineDependencies,
  type VaultSyncStatusWriter,
} from "../../src/server/engine";
import { createTestRuntime } from "./engine-runtime";
import { createMockCoordinatorSocketService } from "./coordinator";
import { createSqliteCoordinator, DEFAULT_TEST_LIMITS } from "./sqlite-coordinator";

export const author = {
  sid: "sid-1",
  authExpiresAt: Number.MAX_SAFE_INTEGER,
  userId: "user-1",
  vaultId: testId("vault-1"),
  localVaultId: testId("local-1"),
};

type Options = Pick<
  VaultEngineDependencies,
  | "runtime"
  | "databaseCapacity"
  | "socketGateway"
  | "blobGracePeriodMs"
  | "createVerifier"
  | "initialLimits"
  | "canApplyPolicy"
  | "readAccess"
>;

export async function createTestEngine(overrides: Partial<Options> = {}) {
  const sqlite = await createSqliteCoordinator(author.vaultId);
  const objects = new Set<string>();
  async function deleteMany(keys: readonly string[]): Promise<{ failedKeys: string[] }> {
    for (const key of keys) objects.delete(key);
    return { failedKeys: [] };
  }
  const blobStorage = {
    putCiphertext: vi
      .fn<VaultEngineDependencies["blobStorage"]["putCiphertext"]>()
      .mockResolvedValue("stored"),
    download: vi.fn<VaultEngineDependencies["blobStorage"]["download"]>(),
    exists: async (key: string) => objects.has(key),
    delete: async (key: string) => {
      objects.delete(key);
    },
    deleteMany: vi.fn(deleteMany),
    deleteByPrefix: async (prefix: string) => {
      for (const key of objects) if (key.startsWith(prefix)) objects.delete(key);
    },
  };
  // Keep the real fixture deletion and its effects, but let tests control
  // the instant the storage backend confirms the next batch.
  function holdNextDeletion() {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    blobStorage.deleteMany.mockImplementationOnce(async (keys) => {
      started.resolve();
      await release.promise;
      return deleteMany(keys);
    });
    return { started: started.promise, release: release.resolve };
  }
  // Pause the next commitV3 prepare() hash so tests can interleave concurrent
  // revocation, pause, purge, or quota pressure before the transaction runs.
  function holdNextPreflight() {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (algorithm, data) => {
      const digest = await original(algorithm, data);
      started.resolve();
      await release.promise;
      return digest;
    });
    return { started: started.promise, release: release.resolve };
  }
  let dueAt: number | null = null;
  const alarm = {
    getAlarm: () => dueAt,
    setAlarm: vi.fn((at: number) => {
      dueAt = at;
    }),
    deleteAlarm: () => {
      dueAt = null;
    },
  } satisfies MaintenanceAlarm;
  const scheduler = new PersistentMaintenanceScheduler(sqlite.handle, alarm, "[test]");
  const statusWriter = { upsert: vi.fn<VaultSyncStatusWriter["upsert"]>(async () => {}) };
  const engine = createVaultEngine({
    storageHandle: sqlite.handle,
    storage: sqlite.lifecycle,
    socketGateway: createMockCoordinatorSocketService(),
    socketCounter: { count: () => 0 },
    blobStorage,
    objectKeyBuilder: { blobObjectKey, blobObjectKeyPrefix },
    maintenanceScheduler: scheduler,
    statusWriter,
    canApplyPolicy: async () => true,
    initialLimits: { readInitialVaultLimits: async () => DEFAULT_TEST_LIMITS },
    readAccess: async () => ({ suspended: false, grants: [] }),
    authorizationLifetimeMs: 900_000,
    createVerifier: (requireAccess) => ({
      verifySyncToken: async () => {
        requireAccess({ ...author, accessVersion: 1 });
        return {
          ...author,
          socketExp: Math.floor(author.authExpiresAt / 1000),
          sub: author.userId,
          displayName: "User",
          accessVersion: 1,
          exp: Math.floor((overrides.runtime?.now() ?? Date.now()) / 1000) + 120,
        };
      },
    }),
    ...overrides,
  });
  onTestFinished(() => engine.dispose());
  const graceMs = overrides.blobGracePeriodMs ?? 60 * 60 * 1000;
  const now = () => overrides.runtime?.now() ?? Date.now();
  async function upload(blobId: string, size: number) {
    const at = now();
    const deadline = at + graceMs;
    const wake = sqlite.unitOfWork.run((stores) => {
      const existing = stores.blobs.readBlob(blobId);
      stores.blobs.persistStage(blobId, { sizeBytes: size, now: at, deleteAfter: deadline });
      if (!existing) stores.state.adjustStorageUsedBytes(size);
      return stores.maintenance.enqueueEarlier("blob_gc", Math.max(deadline, at + GC_QUIET_MS), at);
    });
    if (wake) await scheduler.ensureArmed();
    objects.add(`${author.vaultId}/${blobId}`);
  }
  async function reserveV3(blobId: string, sizeBytes: number) {
    const result = await engine.uploads.begin(
      author,
      {
        transferId: crypto.randomUUID(),
        mutationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        baseRevision: 0,
        root: { blobId, kind: "block", sizeBytes },
        reuseRoot: false,
        checksum: new Uint8Array(32),
        memberKind: null,
        expectedMembers: 0,
      },
      undefined,
      () => true,
    );
    const rootGeneration = sqlite.blobStore.readBlob(blobId)?.storageGeneration;
    if (!rootGeneration) throw new Error(`missing storageGeneration for ${blobId}`);
    objects.add(
      blobObjectKey(author.vaultId, blobId, { kind: "block", generation: rootGeneration }),
    );
    return { ...result, rootGeneration };
  }
  return {
    engine,
    sqlite,
    objects,
    blobStorage,
    holdNextDeletion,
    holdNextPreflight,
    alarm,
    scheduler,
    statusWriter,
    upload,
    reserveV3,
  };
}

export async function createGcFixture(options: Pick<Partial<Options>, "canApplyPolicy"> = {}) {
  const clock = createTestRuntime();
  const fixture = await createTestEngine({ runtime: clock, blobGracePeriodMs: 10, ...options });
  const limit = (storageLimitBytes: number) =>
    fixture.engine.vault.applyPolicy(author.vaultId, {
      ...DEFAULT_TEST_LIMITS,
      storageLimitBytes,
    });
  const usage = () => fixture.engine.vault.storageStatus().storageUsedBytes;
  return { ...fixture, clock, limit, usage };
}
