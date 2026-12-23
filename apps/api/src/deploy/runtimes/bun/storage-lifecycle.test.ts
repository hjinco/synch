import { testId } from "../../../../test/helpers/uuid";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { CoordinatorHealthStore } from "../../../server/engine/adapters/sqlite/health-store";
import { restoredSessions, uploadPlan } from "../../../../test/helpers/upload-sessions";
import { sealUpload } from "../../../../test/helpers/v3-commit";
import { openExclusiveSqliteConnection, SqliteCoordinatorStorageHandle } from "./storage-handle";
import { SqliteCoordinatorStorage } from "./storage-lifecycle";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
  testSession,
} from "../../../../test/helpers/sqlite-coordinator";

afterEach(() => {
  closeAllTestSqliteCoordinators();
});

describe("sqlite backend: storage lifecycle", () => {
  it("counts uploads committed after reopening a vault and before its next summary", async () => {
    const { sqlite, healthStore } = await createSqliteCoordinator();
    expect(healthStore.readHealthSnapshot(100, 0)).toMatchObject({
      entryCount: 0,
      liveBlobCount: 0,
    });
    const path = sqlite.filename;
    sqlite.close(true);

    using reopened = openExclusiveSqliteConnection(path);
    await new SqliteCoordinatorStorage(reopened).migrate();
    const handle = new SqliteCoordinatorStorageHandle(reopened);
    const { uploads, commitV3 } = restoredSessions(handle, () => 200);
    const session = testSession();
    const file = await sealUpload(uploads, session, uploadPlan("after-restart"));
    expect((await commitV3(session, { mutations: [file] })).broadcastCursor).toBe(1);
    const health = new CoordinatorHealthStore(handle, { count: () => 0 });
    expect(health.readHealthSnapshot(200, 0)).toMatchObject({ entryCount: 1, liveBlobCount: 1 });
  });

  it("opens independent WAL databases from the migrated schema", async () => {
    const first = await createSqliteCoordinator(testId("first"));
    const second = await createSqliteCoordinator(testId("second"));

    expect(first.cursorStore.readVaultId()).toBe(testId("first"));
    expect(second.cursorStore.readVaultId()).toBe(testId("second"));
    expect(second.sqlite.query("PRAGMA journal_mode").values()[0][0]).toBe("wal");
    expect(second.sqlite.query("PRAGMA locking_mode").values()[0][0]).toBe("exclusive");
    await first.lifecycle.purgeVaultState();
    expect(second.cursorStore.readVaultId()).toBe(testId("second"));
  });

  it("migrate() creates the coordinator schema", async () => {
    using sqlite = new Database(":memory:");
    const lifecycle = new SqliteCoordinatorStorage(sqlite);
    await lifecycle.migrate();

    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    expect(names).toEqual(
      expect.arrayContaining(["entries", "entry_versions", "blobs", "coordinator_state"]),
    );
  });

  it("purgeVaultState() clears rows but leaves the schema intact for reuse", async () => {
    const { sqlite, commitV3, sealBlock, cursorStore, entryStore, healthStore } =
      await createSqliteCoordinator();
    const session = testSession();
    await commitV3(session, {
      mutations: [
        sealBlock(session, {
          mutationId: testId("m1"),
          entryId: testId("entry-1"),
          baseRevision: 0,
          metadata: "ciphertext",
        }),
      ],
    });
    expect(entryStore.readEntry(testId("entry-1"))).not.toBeNull();
    expect(healthStore.readHealthSnapshot(100, 0)?.entryCount).toBe(1);

    const lifecycle = new SqliteCoordinatorStorage(sqlite);
    const handle = new SqliteCoordinatorStorageHandle(sqlite);
    await lifecycle.purgeVaultState();

    expect(entryStore.readEntry(testId("entry-1"))).toBeNull();
    expect(healthStore.readHealthSnapshot(100, 0)).toBeNull();
    expect(handle.exec("SELECT * FROM coordinator_state").toArray()).toEqual([]);

    // schema must still exist so the vault can be re-provisioned
    cursorStore.ensureVaultState(testId("vault-1"), {
      storageLimitBytes: 1,
      versionHistoryRetentionDays: 1,
    });
    expect(cursorStore.readVaultId()).toBe(testId("vault-1"));
    expect(healthStore.readHealthSnapshot(100, 0)).toMatchObject({
      entryCount: 0,
      liveBlobCount: 0,
    });
  });
});
