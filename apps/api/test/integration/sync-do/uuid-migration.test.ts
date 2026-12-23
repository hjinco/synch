import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { expect, it, vi } from "vitest";
import { verifyV3Migration } from "../../helpers/v3-migration";
import migrations from "../../../drizzle-do/migrations";
import { DurableCoordinatorStorage } from "../../../src/deploy/runtimes/cloudflare/durable-object-storage";
import { DurableObjectCoordinatorStorageHandle } from "../../../src/deploy/runtimes/cloudflare/storage-handle";
import { SqliteCoordinatorUnitOfWork } from "../../../src/server/engine/adapters/sqlite/unit-of-work";

async function installLegacySchema(storage: DurableObjectStorage, version = 8) {
  // The constructor initialized this fresh test object at the latest schema.
  await storage.deleteAll();
  await migrate(drizzle(storage), {
    journal: { entries: migrations.journal.entries.slice(0, version + 1) },
    migrations: migrations.migrations,
  });
}

it("upgrades populated 0008 Durable Object storage with the bundled migrations", async () => {
  const stub = env.SYNC_COORDINATOR.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (_instance, state) => {
    await installLegacySchema(state.storage);
    const entry = crypto.randomUUID();
    const blob = crypto.randomUUID();
    const local = crypto.randomUUID();
    const user = crypto.randomUUID();
    const { sql } = state.storage;
    sql.exec("INSERT INTO blobs VALUES (?, 'staged', 5, 1, 1, 2)", blob);
    sql.exec(
      "INSERT INTO entries VALUES (?, 1, ?, 'ciphertext', 0, 1, 1, ?, ?, NULL)",
      entry,
      blob,
      user,
      local,
    );

    const lifecycle = new DurableCoordinatorStorage(state);
    await lifecycle.migrate();
    // Verify Drizzle can read the journal written by the DO on upgrade.
    await migrate(drizzle(state.storage), migrations);

    const { stores } = new SqliteCoordinatorUnitOfWork(
      new DurableObjectCoordinatorStorageHandle(state.storage),
    );
    expect(stores.entries.readEntry(entry)).toMatchObject({
      entryId: entry,
      blobId: blob,
      lastMutationId: null,
      encryptedMetadata: "ciphertext",
    });
    expect(stores.gc.dueBlobIds(3, 1, 3)).toEqual([blob]);
    expect(stores.gc.readCandidates([blob], 3)).toMatchObject([
      { blobId: blob, hasCurrentReference: true },
    ]);
    expect(
      sql
        .exec(`SELECT length(entry_id) AS bytes, updated_by_user_id AS author,
			length(updated_by_local_vault_id) AS device FROM entries`)
        .one(),
    ).toEqual({ bytes: 16, author: user, device: 16 });
  });
});

it("only checks the migration journal on a current Durable Object", async () => {
  const stub = env.SYNC_COORDINATOR.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (_instance, state) => {
    const exec = vi.spyOn(state.storage.sql, "exec");
    try {
      await new DurableCoordinatorStorage(state).migrate();
      expect(exec).toHaveBeenCalledTimes(2);
      for (const [query] of exec.mock.calls) expect(query).toContain("__drizzle_migrations");
    } finally {
      exec.mockRestore();
    }
  });
});

it("logs the failed migration and SQLite constraint, rolls back and permits retry", async () => {
  const vaultId = crypto.randomUUID();
  const stub = env.SYNC_COORDINATOR.getByName(vaultId);
  await runInDurableObject(stub, async (_instance, state) => {
    await installLegacySchema(state.storage);
    const { sql } = state.storage;
    const blob = crypto.randomUUID();
    sql.exec("INSERT INTO blobs VALUES (?, 'staged', 5, 1, 1, 2)", blob);
    sql.exec(
      "INSERT INTO entries VALUES (?, 1, ?, 'ciphertext', 0, 1, 1, 'user', ?, NULL)",
      crypto.randomUUID(),
      blob,
      "private-invalid-id",
    );

    const lifecycle = new DurableCoordinatorStorage(state);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(lifecycle.migrate()).rejects.toThrow("check_updated_by_local_vault_id_uuid");
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "[sync-coordinator] migration failed",
        expect.objectContaining({
          objectId: state.id.toString(),
          vaultId,
          migration: "0009_pack_uuid_ids",
          statementNumber: expect.any(Number),
          error: expect.objectContaining({
            message: expect.stringContaining("check_updated_by_local_vault_id_uuid"),
          }),
        }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toMatch(
        /private-invalid-id|ciphertext|INSERT INTO/,
      );
      expect(
        sql.exec("SELECT blob_id FROM blobs INDEXED BY idx_blobs_state_delete_after").one(),
      ).toEqual({ blob_id: blob });
      expect(sql.exec("SELECT max(created_at) AS version FROM __drizzle_migrations").one()).toEqual(
        { version: migrations.journal.entries[8].when },
      );

      sql.exec("UPDATE entries SET updated_by_local_vault_id = ?", crypto.randomUUID());
      await lifecycle.migrate();
      expect(sql.exec("SELECT length(blob_id) AS bytes FROM blobs").one()).toEqual({ bytes: 16 });
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});

it("upgrades a populated 0009 Durable Object and purges shared pages with foreign keys enabled", async () => {
  const stub = env.SYNC_COORDINATOR.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (_instance, state) => {
    await installLegacySchema(state.storage, 9);
    await verifyV3Migration(
      new DurableObjectCoordinatorStorageHandle(state.storage),
      new DurableCoordinatorStorage(state),
    );
    expect(
      state.storage.sql.exec("SELECT max(created_at) AS version FROM __drizzle_migrations").one(),
    ).toEqual({ version: migrations.journal.entries.at(-1)?.when });
  });
});

it("preserves upload and read pins while replacing the shared transfer index on 0010", async () => {
  const stub = env.SYNC_COORDINATOR.getByName(crypto.randomUUID());
  await runInDurableObject(stub, async (_instance, state) => {
    await installLegacySchema(state.storage, 10);
    const { stores } = new SqliteCoordinatorUnitOfWork(
      new DurableObjectCoordinatorStorageHandle(state.storage),
    );
    const writer = crypto.randomUUID();
    const reader = crypto.randomUUID();
    for (const id of [writer, reader])
      stores.blobs.persistStage(id, { now: 1, sizeBytes: 10, deleteAfter: 2 });
    const owner = {
      localVaultId: crypto.randomUUID(),
      userId: "user",
      entryId: crypto.randomUUID(),
      expiresAt: 10,
    };
    const transferId = crypto.randomUUID();
    const readId = crypto.randomUUID();
    expect(
      stores.uploads.insert({
        ...owner,
        rootId: writer,
        transferId,
        mutationId: crypto.randomUUID(),
        baseRevision: 0,
        memberKind: null,
        expectedMembers: 0,
        requestHash: new Uint8Array(32),
        phase: "sealed",
        missingCount: 0,
      }),
    ).toBe(true);
    expect(stores.leases.insertRead({ ...owner, rootId: reader, readId, revision: 1 })).toBe(true);

    await new DurableCoordinatorStorage(state).migrate();
    const pinned = (id: string, now: number) =>
      stores.gc.readCandidates([id], now)[0].hasActiveTransfer;
    for (const id of [writer, reader]) {
      expect(pinned(id, 9)).toBe(true);
      expect(pinned(id, 10)).toBe(false);
    }
    stores.uploads.commit(transferId, 9);
    expect(pinned(writer, 9)).toBe(false);
    expect(pinned(reader, 9)).toBe(true);
    stores.leases.closePin(readId, 9, "read");
    expect(pinned(reader, 9)).toBe(false);
  });
});
