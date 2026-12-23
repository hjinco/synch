import path from "node:path";
import { encodeId } from "../../src/server/db/do/uuid";
import { communityPolicy } from "../../src/deploy/editions/community";
import {
  parseBunServerConfig,
  type BunBlobConfig,
} from "../../src/deploy/targets/bun-community/config";
import { createBunRuntime } from "../../src/deploy/targets/bun-community/application";
import { serveBun } from "../../src/deploy/runtimes/bun/server";
import { shutdownBunServer } from "../../src/deploy/runtimes/bun/shutdown";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/bun/local-disk-object-storage";
import { S3BlobObjectStorage } from "../../src/deploy/runtimes/bun/s3-object-storage";
import {
  openExclusiveSqliteConnection,
  SqliteCoordinatorStorageHandle,
} from "../../src/deploy/runtimes/bun/storage-handle";
import type { BlobObjectRepository } from "../../src/server/engine";
import { SqliteCoordinatorUnitOfWork } from "../../src/server/engine/adapters/sqlite/unit-of-work";
import { createMutationBatch } from "../../src/server/engine/application/entries/persist-mutation";
import { planEntryChange } from "../../src/server/engine/domain/replication/entry-policy";
import { historyExpiry } from "../../src/server/engine/domain/replication/history-policy";

type LegacySeedRequest = {
  vaultId: string;
  entryId: string;
  mutationId: string;
  baseRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
};

function createBlobStorage(config: BunBlobConfig): BlobObjectRepository {
  if (config.kind === "s3") {
    return new S3BlobObjectStorage({
      endpoint: config.endpoint,
      bucket: config.bucket,
      region: config.region,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
  }
  return new LocalDiskBlobObjectStorage(config.directory);
}

async function main(): Promise<void> {
  const config = parseBunServerConfig(process.env);
  const blobStorage = createBlobStorage(config.blob);
  if (blobStorage instanceof LocalDiskBlobObjectStorage) await blobStorage.initialize();
  const runtime = await createBunRuntime({
    dataDir: config.dataDir,
    publicUrl: config.publicUrl,
    corsOrigin: config.corsOrigin,
    betterAuthSecret: config.betterAuthSecret,
    authAllowedEmails: config.authAllowedEmails,
    googleClientId: config.googleClientId,
    googleClientSecret: config.googleClientSecret,
    githubClientId: config.githubClientId,
    githubClientSecret: config.githubClientSecret,
    emailAndPassword: config.emailAndPassword,
    oidc: config.oidc,
    syncTokenSecret: config.syncTokenSecret,
    syncTokenTtlSeconds: config.syncTokenTtlSeconds,
    versionHistoryRetentionDays: config.versionHistoryRetentionDays,
    blobStorage,
  });

  const runtimesMap = (
    runtime.coordinatorNamespace as unknown as {
      runtimes: Map<string, { close(): Promise<void> }>;
    }
  ).runtimes;

  const configuredLimits = communityPolicy(config.versionHistoryRetentionDays).configuredLimits;

  // Serialize legacy whole-blob seeding per vault while leaving other vaults untouched.
  const seedQueues = new Map<string, Promise<unknown>>();
  function enqueueSeed<T>(vaultId: string, work: () => Promise<T>): Promise<T> {
    const previous = seedQueues.get(vaultId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    seedQueues.set(vaultId, next);
    void next
      .catch(() => {})
      .finally(() => {
        if (seedQueues.get(vaultId) === next) seedQueues.delete(vaultId);
      });
    return next;
  }

  async function handleLegacySeed(request: Request): Promise<Response> {
    try {
      const header = request.headers.get("x-legacy-seed");
      if (!header) return Response.json({ error: "missing_header" }, { status: 400 });
      const seed = JSON.parse(header) as LegacySeedRequest;
      const payload =
        seed.op === "upsert" && seed.blobId ? new Uint8Array(await request.arrayBuffer()) : null;

      return await enqueueSeed(seed.vaultId, async () => {
        const coord = runtime.coordinatorNamespace.getOrCreateRuntime(seed.vaultId);
        await coord.ready;
        const open = runtimesMap.get(seed.vaultId);
        if (open) {
          await open.close();
          runtimesMap.delete(seed.vaultId);
        }

        if (payload && seed.blobId) {
          const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
          await blobStorage.putCiphertext(`${seed.vaultId}/${seed.blobId}`, payload, checksum);
        }

        const filePath = path.join(config.dataDir, "vaults", `${seed.vaultId}.sqlite`);
        const sqlite = openExclusiveSqliteConnection(filePath);
        try {
          const storageHandle = new SqliteCoordinatorStorageHandle(sqlite);
          const unitOfWork = new SqliteCoordinatorUnitOfWork(storageHandle);
          const result = unitOfWork.run((stores) => {
            if (!stores.state.readSessionState()) {
              stores.state.ensureVaultState(seed.vaultId, configuredLimits);
            }
            const session = stores.state.readSessionState();
            if (!session) throw new Error(`Missing coordinator_state for vault ${seed.vaultId}`);
            const now = Date.now();
            if (payload && seed.blobId) {
              storageHandle.exec(
                `INSERT INTO blobs (blob_id, state, size_bytes, created_at, last_uploaded_at, delete_after)
               VALUES (?, 'staged', ?, ?, ?, ?)`,
                encodeId(seed.blobId),
                payload.byteLength,
                now,
                now,
                now + 3_600_000,
              );
              storageHandle.exec(
                `UPDATE coordinator_state SET storage_used_bytes = storage_used_bytes + ?`,
                payload.byteLength,
              );
            }
            const writes = createMutationBatch(stores, () => crypto.randomUUID(), [seed.entryId]);
            const current = writes.readEntry(seed.entryId);
            const change = planEntryChange(
              {
                mutation: {
                  entryId: seed.entryId,
                  mutationId: seed.mutationId,
                  baseRevision: seed.baseRevision,
                  op: seed.op,
                  blobId: seed.op === "delete" ? null : seed.blobId,
                  encryptedMetadata: seed.encryptedMetadata,
                },
                current,
                cursor: session.currentCursor,
                author: {
                  vaultId: seed.vaultId,
                  userId: "legacy-seed-user",
                  localVaultId: crypto.randomUUID(),
                },
                now,
                versionExpiresAt: historyExpiry(now, session.versionHistoryRetentionDays),
                origin: "edit",
              },
              { replay: "entry", promoteWhole: seed.op === "upsert" && seed.blobId !== null },
            );
            writes.persist(change);
            writes.flush();
            stores.state.saveCommit(change.result.cursor, now);
            return change.result;
          });
          return Response.json({ results: [result] });
        } finally {
          sqlite.close(true);
        }
      });
    } catch (error) {
      console.error("[self-host-test] seed failed", error);
      return Response.json(
        { error: error instanceof Error ? (error.stack ?? error.message) : String(error) },
        { status: 500 },
      );
    }
  }

  const wrappedRuntime = {
    ...runtime,
    fetch: (request: Request) => {
      if (
        request.method === "POST" &&
        new URL(request.url).pathname === "/__test/seed-legacy-whole"
      ) {
        return handleLegacySeed(request);
      }
      return runtime.fetch(request);
    },
  };

  const server = serveBun({
    runtime: () => wrappedRuntime,
    port: config.port,
    hostname: config.host,
    requestTimeoutMs: config.requestTimeoutMs,
  });

  console.log(
    `[self-host-test] listening on ${config.host}:${config.port}, data dir ${config.dataDir}`,
  );

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = () => {
    if (shutdownPromise) return;
    shutdownPromise = shutdownBunServer({
      server,
      dispose: runtime.dispose,
    })
      .then((result) => {
        if ("error" in result) throw result.error;
      })
      .catch((error: unknown) => {
        console.error("[self-host-test] shutdown failed", error);
        process.exit(1);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  console.error("[self-host-test] failed to start", error);
  process.exit(1);
});
