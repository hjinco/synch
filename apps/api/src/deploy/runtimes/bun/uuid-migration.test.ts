import type { Database } from "bun:sqlite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vitest";
import { verifyV3Migration } from "../../../../test/helpers/v3-migration";
import { purgeEntryHistory } from "../../../server/engine/application/blobs/lifecycle";
import { SqliteCoordinatorUnitOfWork } from "../../../server/engine/adapters/sqlite/unit-of-work";
import { openExclusiveSqliteConnection, SqliteCoordinatorStorageHandle } from "./storage-handle";
import { SqliteCoordinatorStorage } from "./storage-lifecycle";

function installLegacySchema(sqlite: Database, version = 8) {
  const migrations = readMigrationFiles({ migrationsFolder: "./drizzle-do" });
  for (const migration of migrations.slice(0, version + 1)) {
    for (const statement of migration.sql) sqlite.exec(statement);
  }
  sqlite.exec(
    "CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)",
  );
  sqlite
    .prepare("INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)")
    .run(migrations[version].hash, migrations[version].folderMillis);
}

it("rolls back the table and index rebuild on an ID collision", async () => {
  const sqlite = openExclusiveSqliteConnection(":memory:");
  try {
    installLegacySchema(sqlite);
    // A legacy SQLite TEXT column can also hold bytes from a manual import.
    const blob = crypto.randomUUID();
    sqlite.prepare("INSERT INTO blobs VALUES (?, 'live', 10, 1, 1, NULL)").run(blob);
    sqlite.prepare("INSERT INTO blobs VALUES (unhex(?, '-'), 'live', 20, 1, 1, NULL)").run(blob);
    await expect(new SqliteCoordinatorStorage(sqlite).migrate()).rejects.toMatchObject({
      cause: { code: "SQLITE_CONSTRAINT_PRIMARYKEY" },
    });
    expect(sqlite.prepare("SELECT blob_id FROM blobs WHERE size_bytes = 10").get()).toEqual({
      blob_id: blob,
    });
    expect(
      sqlite
        .prepare("SELECT count(*) AS n FROM blobs INDEXED BY idx_blobs_state_delete_after")
        .get(),
    ).toEqual({ n: 2 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get()).toEqual({
      n: 1,
    });
  } finally {
    sqlite.close(true);
  }
});

it.each([
  "legacy",
  "00112233-4455-4677-8899-AABBCCDDEEFF",
  "00112233-4455-4677-8899-aabbccddeefz",
  "00112233-4455-9677-8899-aabbccddeeff",
  "00112233-4455-4677-7899-aabbccddeeff",
])("rejects invalid nullable IDs without losing the old value (%s)", async (invalid) => {
  const sqlite = openExclusiveSqliteConnection(":memory:");
  try {
    installLegacySchema(sqlite);
    sqlite
      .prepare("INSERT INTO entries VALUES (?, 1, ?, 'encrypted', 0, 1, 1, 'user', ?, NULL)")
      .run(crypto.randomUUID(), invalid, crypto.randomUUID());
    await expect(new SqliteCoordinatorStorage(sqlite).migrate()).rejects.toMatchObject({
      cause: { code: "SQLITE_CONSTRAINT_CHECK" },
    });
    expect(sqlite.prepare("SELECT blob_id FROM entries").get()).toEqual({ blob_id: invalid });
  } finally {
    sqlite.close(true);
  }
});

it("preserves the Nil and Max UUIDs accepted by Zod", async () => {
  const sqlite = openExclusiveSqliteConnection(":memory:");
  try {
    installLegacySchema(sqlite);
    const ids = ["00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"];
    for (const id of ids) {
      sqlite.prepare("INSERT INTO blobs VALUES (?, 'staged', 1, 1, 1, 2)").run(id);
    }
    await new SqliteCoordinatorStorage(sqlite).migrate();
    const { stores } = new SqliteCoordinatorUnitOfWork(new SqliteCoordinatorStorageHandle(sqlite));
    for (const id of ids) expect(stores.blobs.readBlob(id)?.blobId).toBe(id);
  } finally {
    sqlite.close(true);
  }
});

it("upgrades populated 0008 vaults without changing identity, history or accounting", async () => {
  const sqlite = openExclusiveSqliteConnection(":memory:");
  try {
    installLegacySchema(sqlite);

    const vault = crypto.randomUUID();
    const user = crypto.randomUUID(); // Even UUID-shaped Better Auth IDs stay TEXT.
    const local = crypto.randomUUID();
    const entry = crypto.randomUUID();
    const mutation = crypto.randomUUID();
    const version = crypto.randomUUID();
    const blob = "00112233-4455-4677-8899-aabbccddeeff";

    sqlite
      .prepare(`INSERT INTO coordinator_state
			(id, vault_id, current_cursor, storage_used_bytes, storage_limit_bytes, max_file_size_bytes)
			VALUES (1, ?, 7, 10, 100, 20)`)
      .run(vault);
    sqlite.prepare("INSERT INTO local_vault_connections VALUES (?, ?, 123)").run(user, local);
    sqlite.prepare("INSERT INTO blobs VALUES (?, 'live', 10, 10, 10, NULL)").run(blob);
    sqlite
      .prepare(`INSERT INTO entries VALUES (?, 2, NULL, 'tombstone', 1, 7, 12, ?, ?, ?)`)
      .run(entry, user, local, mutation);
    sqlite
      .prepare(`INSERT INTO entry_versions VALUES
			(?, ?, 1, 'upsert', ?, 'ciphertext', 'auto', 10, 10, 1000, ?, ?)`)
      .run(version, entry, blob, user, local);

    const lifecycle = new SqliteCoordinatorStorage(sqlite);
    await lifecycle.migrate();
    await lifecycle.migrate();

    expect(
      sqlite
        .prepare("SELECT hex(blob_id) AS bytes FROM blobs WHERE typeof(blob_id) = 'blob'")
        .all(),
    ).toEqual([{ bytes: "00112233445546778899AABBCCDDEEFF" }]);
    expect(
      sqlite
        .prepare(`SELECT updated_by_user_id, created_by_user_id, user_id,
			length(updated_by_local_vault_id), length(created_by_local_vault_id), length(local_vault_id)
			FROM entries, entry_versions, local_vault_connections`)
        .values()[0],
    ).toEqual([user, user, user, 16, 16, 16]);
    const work = new SqliteCoordinatorUnitOfWork(new SqliteCoordinatorStorageHandle(sqlite));
    const { state, entries, versions, blobs, blobReferences, connections } = work.stores;
    expect(state.readVaultId()).toBe(vault);
    expect(state.currentCursor()).toBe(7);
    expect(state.readStorageUsedBytes()).toBe(10);
    expect(entries.readEntry(entry)).toMatchObject({
      entryId: entry,
      deleted: true,
      blobId: null,
      lastMutationId: mutation,
      encryptedMetadata: "tombstone",
    });
    expect(versions.listEntryVersions(entry, null, 20, 10)).toMatchObject([
      { versionId: version, blobId: blob, encryptedMetadata: "ciphertext" },
    ]);
    expect(versions.readRestoreSource(entry, version)?.blobId).toBe(blob);
    expect(entries.listDeletedEntries(null, 20, 10)).toMatchObject([{ entryId: entry }]);
    expect(blobReferences.read(blob, 20).hasRetainedHistory).toBe(true);
    work.run((stores) => purgeEntryHistory(stores, entry, 20));
    expect(blobs.readBlob(blob)).toMatchObject({ state: "pending_delete", deleteAfter: 20 });

    connections.deleteLocalVaultConnection(user, local);
    expect(sqlite.prepare("SELECT * FROM local_vault_connections").all()).toEqual([]);
    expect(sqlite.query("PRAGMA integrity_check").values()[0][0]).toBe("ok");
  } finally {
    sqlite.close(true);
  }
});

it("upgrades a populated 0009 vault and purges shared pages with foreign keys enabled", async () => {
  const sqlite = openExclusiveSqliteConnection(":memory:");
  try {
    installLegacySchema(sqlite, 9);
    await verifyV3Migration(
      new SqliteCoordinatorStorageHandle(sqlite),
      new SqliteCoordinatorStorage(sqlite),
    );
    expect(sqlite.query("PRAGMA integrity_check").values()[0][0]).toBe("ok");
  } finally {
    sqlite.close(true);
  }
});
