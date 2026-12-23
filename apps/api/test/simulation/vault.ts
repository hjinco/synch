import {
  createVaultEngine,
  PersistentMaintenanceScheduler,
  type BlobObjectRepository,
} from "../../src/server/engine";
import { blobObjectKey, blobObjectKeyPrefix } from "../../src/server/platform/blob/object-key";
import { blobs, coordinatorState } from "../../src/server/db/do";
import { createTestRuntime } from "../helpers/engine-runtime";
import { createSqliteCoordinator, DEFAULT_TEST_LIMITS } from "../helpers/sqlite-coordinator";
import { testId } from "../helpers/uuid";

// The engine owns all revisions, transfers, access checks and receipts. Only
// external storage, authentication, time and socket delivery are simulated.
function ciphertextStore(objects: Map<string, Uint8Array<ArrayBuffer>>): BlobObjectRepository {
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

// Rows from an existing vault, already encrypted by the fixture. No V2
// session, blob upload, mutation or receipt is part of a simulation.
export type LegacySnapshot = readonly {
  entryId: string;
  blobId: string;
  body: string;
  encryptedMetadata: string;
  deletion: string | null;
}[];

function loadSnapshot(
  sqlite: Awaited<ReturnType<typeof createSqliteCoordinator>>,
  files: LegacySnapshot,
) {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const localId = testId("legacy-device");
  const { db } = sqlite.handle;
  let cursor = 0;
  let storageUsedBytes = 0;
  for (const { entryId, blobId, body, encryptedMetadata, deletion } of files) {
    const bytes = Buffer.from(body, "base64");
    objects.set(blobObjectKey(sqlite.vaultId, blobId), bytes);
    storageUsedBytes += bytes.length;
    db.insert(blobs)
      .values({
        blobId,
        kind: "whole",
        state: "live",
        sizeBytes: bytes.length,
        createdAt: 1,
        lastUploadedAt: 1,
      })
      .run();
    const deleted = deletion !== null;
    cursor += deleted ? 2 : 1;
    sqlite.entryStore.upsertEntry({
      entryId,
      revision: deleted ? 2 : 1,
      blobId: deleted ? null : blobId,
      deleted,
      encryptedMetadata: deletion ?? encryptedMetadata,
      updatedSeq: cursor,
      updatedAt: 1,
      updatedByUserId: "user-1",
      updatedByLocalVaultId: localId,
      lastMutationId: null,
    });
    if (deleted) {
      sqlite.historyStore.insertEntryVersion({
        entryId,
        versionId: testId("previous-" + entryId),
        sourceRevision: 1,
        opType: "upsert",
        blobId,
        encryptedMetadata,
        reason: "before_delete",
        bucketStartMs: null,
        createdAt: 1,
        expiresAt: Number.MAX_SAFE_INTEGER,
        createdByUserId: "user-1",
        createdByLocalVaultId: localId,
      });
    }
  }
  if (cursor) db.update(coordinatorState).set({ currentCursor: cursor, storageUsedBytes }).run();
  return objects;
}

export async function createVault(snapshot: LegacySnapshot = []) {
  const storage = process.env.SYNCH_SIMULATION_MEMORY_SQLITE === "1" ? "memory" : "file";
  const sqlite = await createSqliteCoordinator(undefined, undefined, storage);
  const objects = loadSnapshot(sqlite, snapshot);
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
    blobStorage: ciphertextStore(objects),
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
