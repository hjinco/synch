import { testId } from "../../../../test/helpers/uuid";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { SqliteCoordinatorStorageHandle } from "./storage-handle";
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
    const { sqlite, commitEntries, cursorStore, entryStore } = await createSqliteCoordinator();
    await commitEntries(testSession(), {
      mutations: [
        {
          mutationId: testId("m1"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext",
        },
      ],
    });
    expect(entryStore.readEntry(testId("entry-1"))).not.toBeNull();

    const lifecycle = new SqliteCoordinatorStorage(sqlite);
    const handle = new SqliteCoordinatorStorageHandle(sqlite);
    await lifecycle.purgeVaultState();

    expect(entryStore.readEntry(testId("entry-1"))).toBeNull();
    expect(handle.exec("SELECT * FROM coordinator_state").toArray()).toEqual([]);

    // schema must still exist so the vault can be re-provisioned
    cursorStore.ensureVaultState(testId("vault-1"), {
      storageLimitBytes: 1,
      versionHistoryRetentionDays: 1,
    });
    expect(cursorStore.readVaultId()).toBe(testId("vault-1"));
  });
});
