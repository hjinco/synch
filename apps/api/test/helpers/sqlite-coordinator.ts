import { Buffer } from "node:buffer";
import { envelope } from "./metadata-envelope";
import { testId } from "./uuid";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteCoordinatorUnitOfWork } from "../../src/server/engine/adapters/sqlite/unit-of-work";
import {
  confirmObject,
  reserveObjectRoot,
} from "../../src/server/engine/application/blobs/v3-objects";
import { createV3Commit } from "../../src/server/engine/application/entries/commit-v3";
import { PendingPublications } from "../../src/server/engine/application/transfers/publications";
import { VaultActivity } from "../../src/server/engine/application/vault/activity";
import { systemRuntime } from "../../src/server/engine/adapters/runtime";
import { V3_UPLOAD_IDLE_MS } from "../../src/server/engine/domain/blobs/v3-objects";

import type { SocketSession, V3Mutation, VaultStateLimits } from "../../src/server/engine";
import { CoordinatorHealthStore } from "../../src/server/engine/adapters/sqlite/health-store";
import {
  openExclusiveSqliteConnection,
  SqliteCoordinatorStorageHandle,
} from "../../src/deploy/runtimes/bun/storage-handle";
import { SqliteCoordinatorStorage } from "../../src/deploy/runtimes/bun/storage-lifecycle";

export const DEFAULT_TEST_LIMITS: VaultStateLimits = {
  storageLimitBytes: 1_000_000_000,
  versionHistoryRetentionDays: 1,
};

const openConnections: Array<{ sqlite: Database; dir?: string }> = [];
let migratedSchema: Buffer | undefined;

/**
 * Defaults to a real file with the same `journal_mode = WAL` +
 * `locking_mode = EXCLUSIVE` pragmas the production connection uses.
 * Only simulations opt into memory, which cannot exercise WAL.
 * Call `closeAllTestSqliteCoordinators()` in an `afterEach` to release the file handle and temp directory.
 */
export async function createSqliteCoordinator(
  vaultId = testId("vault-1"),
  limits: VaultStateLimits = DEFAULT_TEST_LIMITS,
  storage: "file" | "memory" = "file",
) {
  const dir =
    storage === "memory" ? undefined : mkdtempSync(path.join(tmpdir(), "synch-sqlite-test-"));
  const filePath = dir ? path.join(dir, "vault.sqlite") : ":memory:";
  // Copy only the empty, migrated database. Each file fixture opens its
  // own file, acquires the production lock and seeds its own vault state.
  if (dir && migratedSchema) writeFileSync(filePath, migratedSchema);
  const sqlite = openExclusiveSqliteConnection(filePath);
  openConnections.push({ sqlite, dir });

  const lifecycle = new SqliteCoordinatorStorage(sqlite);
  if (!dir || !migratedSchema) {
    await lifecycle.migrate();
    if (dir) migratedSchema = sqlite.serialize();
  }

  const handle = new SqliteCoordinatorStorageHandle(sqlite);
  const unitOfWork = new SqliteCoordinatorUnitOfWork(handle);
  const {
    state: cursorStore,
    blobs: blobStore,
    gc: blobGcStore,
    entries: entryStore,
    versions: historyStore,
    connections,
  } = unitOfWork.stores;
  cursorStore.ensureVaultState(vaultId, limits);
  const { commitV3 } = createV3Commit({
    publications: new PendingPublications(),
    unitOfWork,
    activity: new VaultActivity(systemRuntime.now),
    runtime: systemRuntime,
    requireSessionAccess: () => {},
    wake: async () => {},
  });

  function sealBlock(
    session: Pick<SocketSession, "userId" | "localVaultId">,
    {
      entryId,
      mutationId,
      baseRevision,
      metadata = "sealed",
      rootId = crypto.randomUUID(),
      transferId = crypto.randomUUID(),
    }: {
      entryId: string;
      mutationId: string;
      baseRevision: number;
      metadata?: string;
      rootId?: string;
      transferId?: string;
    },
  ): V3Mutation {
    const now = systemRuntime.now();
    unitOfWork.run((stores) => {
      const rootGeneration = reserveObjectRoot(
        { stores, quota: stores.state.readSessionState()! },
        {
          transferId,
          entryId,
          rootId,
          memberKind: null,
          expectedMembers: 0,
          expiresAt: now + V3_UPLOAD_IDLE_MS,
          userId: session.userId,
          localVaultId: session.localVaultId,
          mutationId,
          requestHash: Buffer.alloc(32),
          baseRevision,
        },
        { blobId: rootId, kind: "block", sizeBytes: 64 },
        "new",
        now,
        () => crypto.randomUUID(),
      );
      confirmObject(
        stores,
        {
          transferId,
          blobId: rootId,
          generation: rootGeneration,
          rootGeneration,
          sizeBytes: 64,
          checksum: Buffer.alloc(32),
          ioUntil: null,
        },
        now,
        { row: stores.objects.read(rootId), upload: stores.uploads.read(transferId) },
      );
    });
    return {
      mutationId,
      entryId,
      transferId,
      baseRevision,
      op: "upsert",
      contentRef: { rootKind: "block", rootId },
      encryptedMetadata: envelope(metadata),
    };
  }

  return {
    vaultId,
    sqlite,
    handle,
    lifecycle,
    cursorStore,
    blobStore,
    blobGcStore,
    connections,
    entryStore,
    historyStore,
    unitOfWork,
    commitV3,
    sealBlock,
    healthStore: new CoordinatorHealthStore(handle, { count: () => 0 }),
  };
}

export function closeAllTestSqliteCoordinators(): void {
  while (openConnections.length > 0) {
    const connection = openConnections.pop();
    if (!connection) {
      continue;
    }
    try {
      connection.sqlite.close(true);
    } catch {
      // already closed by the test itself; ignore
    }
    if (connection.dir) rmSync(connection.dir, { recursive: true, force: true });
  }
}

export function testSession(overrides: Partial<SocketSession> = {}): SocketSession {
  return {
    userId: "user-1",
    vaultId: testId("vault-1"),
    localVaultId: testId("local-vault-1"),
    displayName: "User",
    sid: "sid-1",
    authExpiresAt: Number.MAX_SAFE_INTEGER,
    wantsStorageStatus: false,
    wantsPresence: false,
    presenceEntryId: null,
    presenceWatchEntryIds: [],
    ...overrides,
  };
}
