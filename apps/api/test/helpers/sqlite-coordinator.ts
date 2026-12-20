import { testId } from "./uuid";
import { BlobOperationLocks } from "../../src/server/engine/application/blobs/operation-locks";
import { systemRuntime } from "../../src/server/engine/adapters/runtime";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteCoordinatorUnitOfWork } from "../../src/server/engine/adapters/sqlite/unit-of-work";

import type { SocketSession, VaultStateLimits } from "../../src/server/engine";
import { createCommit } from "../../src/server/engine/application/entries/commit";
import { SyncCoordinatorApplicationError } from "../../src/server/engine/application/errors";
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

const openConnections: Array<{ sqlite: Database; dir: string }> = [];
let migratedSchema: Buffer | undefined;

/**
 * Backed by a real file with the same `journal_mode = WAL` +
 * `locking_mode = EXCLUSIVE` pragmas the production connection uses (see
 * `openExclusiveSqliteConnection`), not `:memory:` — an in-memory DB can't
 * run WAL at all, so it would never exercise the configuration this backend
 * actually ships with. Call `closeAllTestSqliteCoordinators()` in an
 * `afterEach` to release the file handle and temp directory.
 */
export async function createSqliteCoordinator(
  vaultId = testId("vault-1"),
  limits: VaultStateLimits = DEFAULT_TEST_LIMITS,
) {
  const dir = mkdtempSync(path.join(tmpdir(), "synch-sqlite-test-"));
  const filePath = path.join(dir, "vault.sqlite");
  // Copy only the empty, migrated database. Every fixture still opens its
  // own file, acquires the production lock and seeds its own vault state.
  if (migratedSchema) writeFileSync(filePath, migratedSchema);
  const sqlite = openExclusiveSqliteConnection(filePath);
  openConnections.push({ sqlite, dir });

  const lifecycle = new SqliteCoordinatorStorage(sqlite);
  if (!migratedSchema) {
    await lifecycle.migrate();
    migratedSchema = sqlite.serialize();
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
  const commit = createCommit({
    blobLocks: new BlobOperationLocks(),
    unitOfWork,
    requireSessionAccess: () => {
      if (cursorStore.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
    },
    blobExists: async () => true,
    now: systemRuntime.now,
    newId: systemRuntime.newId,
    reportError: systemRuntime.reportError,
    ensureMaintenanceArmed: async () => {},
  });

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
    commitEntries: commit,
    unitOfWork,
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
    rmSync(connection.dir, { recursive: true, force: true });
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
