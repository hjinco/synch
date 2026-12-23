import {
  createVaultEngine,
  PersistentMaintenanceScheduler,
  type BlobObjectRepository,
} from "../../src/server/engine";
import { blobObjectKey, blobObjectKeyPrefix } from "../../src/server/platform/blob/object-key";
import { createTestRuntime } from "../helpers/engine-runtime";
import { createSqliteCoordinator, DEFAULT_TEST_LIMITS } from "../helpers/sqlite-coordinator";
import { testId } from "../helpers/uuid";

// The engine owns all revisions, transfers, access checks and receipts. Only
// external storage, authentication, time and socket delivery are simulated.
function ciphertextStore(): BlobObjectRepository {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    async putCiphertext(key, bytes) {
      objects.set(key, bytes.slice());
      return "stored";
    },
    async download(key) {
      const bytes = objects.get(key);
      return bytes ? new Response(bytes).body : null;
    },
    async exists(key) {
      return objects.has(key);
    },
    async delete(key) {
      objects.delete(key);
    },
    async deleteMany(keys) {
      for (const key of keys) objects.delete(key);
      return { failedKeys: [] };
    },
    async deleteByPrefix(prefix) {
      for (const key of objects.keys()) if (key.startsWith(prefix)) objects.delete(key);
    },
  };
}

export async function createVault() {
  const sqlite = await createSqliteCoordinator();
  const runtime = createTestRuntime(0);
  let alarm: number | null = null;
  function session(peer: string) {
    return {
      vaultId: sqlite.vaultId,
      localVaultId: testId("local-" + peer),
      userId: "user-1",
      sid: "sid-" + peer,
      accessVersion: 1,
      authExpiresAt: Number.MAX_SAFE_INTEGER,
    };
  }
  const engine = createVaultEngine({
    runtime,
    storageHandle: sqlite.handle,
    storage: sqlite.lifecycle,
    socketGateway: {
      readSocketSession: () => null,
      listSocketSessions: () => [],
      closeSocket() {},
      closeAllSockets() {},
      broadcastStorageStatus() {},
      broadcastPolicyUpdated() {},
    },
    socketCounter: { count: () => 0 },
    blobStorage: ciphertextStore(),
    objectKeyBuilder: { blobObjectKey, blobObjectKeyPrefix },
    maintenanceScheduler: new PersistentMaintenanceScheduler(
      sqlite.handle,
      {
        getAlarm: () => alarm,
        setAlarm: (at) => {
          alarm = at;
        },
        deleteAlarm: () => {
          alarm = null;
        },
      },
      "[simulation]",
    ),
    statusWriter: { upsert: async () => {} },
    canApplyPolicy: async () => true,
    initialLimits: { readInitialVaultLimits: async () => DEFAULT_TEST_LIMITS },
    readAccess: async () => ({ suspended: false, grants: [] }),
    authorizationLifetimeMs: 900_000,
    createVerifier: (requireAccess) => ({
      async verifySyncToken(token) {
        if (!token) throw new Error("missing peer");
        const peer = session(token);
        requireAccess(peer);
        return { ...peer, sub: peer.userId, socketExp: 900_000, exp: 900_000, displayName: token };
      },
    }),
  });
  return { engine, session, runtime };
}
