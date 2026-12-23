import { decodeId } from "../../../src/server/db/do/uuid";
import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "vitest";

import * as schema from "../../../src/server/db/do";
import { SqliteCoordinatorUnitOfWork } from "../../../src/server/engine/adapters/sqlite/unit-of-work";
import { apiRequest, initializeCoordinatorState } from "../../helpers/api";
import { envelope } from "../../helpers/metadata-envelope";
import { transferClient } from "../../helpers/v3-client";
import {
  createAuthorizedSyncSession,
  commitMutation,
  listDeletedEntries,
  listEntryVersions,
  purgeDeletedEntries,
  uploadBlob,
  uploadBlock,
} from "./helpers";

const { entries, entryVersions } = schema;

describe("sync durable object entry history integration", () => {
  it("seeks past equal timestamps in deleted entries and version history using binary UUIDs", async () => {
    const stub = env.SYNC_COORDINATOR.getByName(crypto.randomUUID());
    await runInDurableObject(stub, (_instance, state) => {
      const { sql } = state.storage;
      const statements: { query: string; params: unknown[] }[] = [];
      const db = drizzle(state.storage, {
        schema,
        logger: { logQuery: (query, params) => statements.push({ query, params }) },
      });
      const { stores } = new SqliteCoordinatorUnitOfWork({
        db,
        exec: (query, ...params) => sql.exec(query, ...params),
      });
      const ids = Array.from({ length: 4 }, () => crypto.randomUUID()).sort();
      const shared = crypto.randomUUID();
      for (const [i, id] of ids.entries()) {
        const at = i === 3 ? 99 : 100;
        stores.entries.upsertEntry({
          entryId: id,
          revision: 2,
          blobId: null,
          deleted: true,
          updatedAt: at,
          updatedSeq: i + 1,
          encryptedMetadata: "encrypted",
          updatedByUserId: "user",
          updatedByLocalVaultId: shared,
          lastMutationId: null,
        });
        for (const entryId of [id, shared]) {
          stores.versions.insertEntryVersion({
            entryId,
            versionId: entryId === shared ? id : crypto.randomUUID(),
            sourceRevision: i + 1,
            opType: "upsert",
            blobId: id,
            encryptedMetadata: "encrypted",
            reason: "before_delete",
            bucketStartMs: null,
            createdAt: at,
            expiresAt: 200,
            createdByUserId: "user",
            createdByLocalVaultId: shared,
          });
        }
      }
      statements.length = 0;
      const deleted = stores.entries.listDeletedEntries(
        { deletedAt: 100, entryId: ids[1] },
        101,
        10,
      );
      const history = stores.versions.listEntryVersions(
        shared,
        { capturedAt: 100, versionId: ids[1] },
        101,
        10,
      );
      expect(deleted.map((row) => row.entryId)).toEqual([ids[0], ids[3]]);
      expect(history.map((row) => row.versionId)).toEqual([ids[0], ids[3]]);
      const plan = statements
        .flatMap(({ query, params }) =>
          sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray(),
        )
        .map((row) => row.detail)
        .join("\n");
      expect(plan).toMatch(
        /SEARCH entries USING INDEX idx_entries_deleted_updated .*updated_at,entry_id/,
      );
      expect(plan).toMatch(
        /SEARCH entry_versions USING INDEX idx_entry_versions_entry_captured_at .*captured_at,version_id/,
      );
      expect(plan).not.toContain("USE TEMP B-TREE");
    });
  });

  it("keeps sampled entry versions, lists history, and restores client-assisted history", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-history"),
    );
    const entryId = testId("entry-history");
    const blobA = crypto.randomUUID();
    const blobB = crypto.randomUUID();

    await commitMutation(
      stub,
      session,
      await uploadBlock(token.token, {
        mutationId: testId("mutation-history-a"),
        entryId,
        baseRevision: 0,
        blobId: blobA,
        body: "body-a",
        metadata: "meta-a",
      }),
    );

    await commitMutation(
      stub,
      session,
      await uploadBlock(token.token, {
        mutationId: testId("mutation-history-b"),
        entryId,
        baseRevision: 1,
        blobId: blobB,
        body: "body-b",
        metadata: "meta-b",
      }),
    );

    const historicalBlob = await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ state: string; delete_after: number | null }>(
          "SELECT state, delete_after FROM blobs WHERE blob_id = unhex(?, '-')",
          blobA,
        )
        .toArray()[0];
      const references = state.storage.sql
        .exec<{ source: string }>(
          `
					SELECT 'current_entry' AS source FROM entries WHERE blob_id = unhex(?, '-')
					UNION
					SELECT 'entry_version' AS source FROM entry_versions WHERE blob_id = unhex(?, '-')
					ORDER BY source
					`,
          blobA,
          blobA,
        )
        .toArray()
        .map((reference) => reference.source);
      return {
        state: row?.state ?? null,
        deleteAfter: row?.delete_after === null ? null : Number(row.delete_after),
        references,
      };
    });
    expect(historicalBlob.state).toBe("pending_delete");
    expect(historicalBlob.references).toEqual([]);
    expect(historicalBlob.deleteAfter).not.toBeNull();

    const history = await listEntryVersions(stub, session, {
      entryId,
      before: null,
      limit: 500,
    });
    expect(history.entryId).toBe(entryId);
    expect(history.versions.map((version) => version.sourceRevision)).toEqual([2]);
    expect(history.versions.map((version) => version.blobId)).toEqual([blobB]);
    expect(history.versions.map((version) => version.encryptedMetadata)).toEqual([
      envelope("meta-b"),
    ]);
    expect(history.versions.map((version) => version.reason)).toEqual(["auto"]);
    expect(history.hasMore).toBe(false);
    expect(history.nextBefore).toBeNull();

    const restore = {
      mutationId: testId("mutation-restore"),
      entryId,
      versionId: history.versions[0].versionId,
      baseRevision: 2,
      op: "upsert" as const,
      contentRef: { rootKind: "block" as const, rootId: blobB },
      encryptedMetadata: envelope("meta-b-restored"),
    };
    const staleRestore = await runInDurableObject(stub, (coordinator) =>
      coordinator.commitMutations(session, {
        type: "commit_mutations",
        requestId: "restore-stale",
        mutations: [{ ...restore, mutationId: testId("mutation-restore-stale"), baseRevision: 1 }],
      }),
    );
    expect(staleRestore.message.results).toMatchObject([
      { status: "rejected", code: "stale_revision" },
    ]);
    const mismatchRestore = await runInDurableObject(stub, (coordinator) =>
      coordinator.commitMutations(session, {
        type: "commit_mutations",
        requestId: "restore-mismatch",
        mutations: [
          {
            ...restore,
            mutationId: testId("mutation-restore-mismatch"),
            op: "delete",
            contentRef: null,
          },
        ],
      }),
    );
    expect(mismatchRestore.message.results).toMatchObject([
      { status: "rejected", code: "version_mismatch" },
    ]);
    const restored = await runInDurableObject(stub, (coordinator) =>
      coordinator.commitMutations(session, {
        type: "commit_mutations",
        requestId: "restore-ok",
        mutations: [restore],
      }),
    );
    expect(restored.message.results).toMatchObject([
      {
        status: "accepted",
        entryId,
        restoredFromVersionId: history.versions[0].versionId,
        restoredFromRevision: 2,
        revision: 3,
      },
    ]);

    const restoredEntry = await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ revision: number; blob_id: ArrayBuffer | null; encrypted_metadata: string }>(
          "SELECT revision, blob_id, encrypted_metadata FROM entries WHERE entry_id = unhex(?, '-')",
          entryId,
        )
        .toArray()[0];
      return { ...row, blob_id: row.blob_id && decodeId(row.blob_id) };
    });
    expect(restoredEntry).toEqual({
      revision: 3,
      blob_id: blobB,
      encrypted_metadata: envelope("meta-b-restored"),
    });

    const pagedHistory = await listEntryVersions(stub, session, {
      entryId,
      before: null,
      limit: 1,
    });
    expect(pagedHistory.versions.map((version) => version.reason)).toEqual(["before_restore"]);
    expect(pagedHistory.hasMore).toBe(true);
    expect(pagedHistory.nextBefore).not.toBeNull();

    const blobStates = await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ blob_id: ArrayBuffer; state: string; delete_after: number | null }>(
          "SELECT blob_id, state, delete_after FROM blobs WHERE blob_id IN (unhex(?, '-'), unhex(?, '-')) ORDER BY blob_id",
          blobA,
          blobB,
        )
        .toArray();
      return rows.map((row) => ({
        blobId: decodeId(row.blob_id),
        state: row.state,
        deleteAfter: row.delete_after === null ? null : Number(row.delete_after),
        references: state.storage.sql
          .exec<{ source: string }>(
            `
						SELECT 'current_entry' AS source FROM entries WHERE blob_id = ?
						UNION
						SELECT 'entry_version' AS source FROM entry_versions WHERE blob_id = ?
						ORDER BY source
						`,
            row.blob_id,
            row.blob_id,
          )
          .toArray()
          .map((reference) => reference.source),
      }));
    });
    const blobAState = blobStates.find((blob) => blob.blobId === blobA);
    if (blobAState) {
      expect(blobAState).toEqual({
        blobId: blobA,
        state: "pending_delete",
        deleteAfter: expect.any(Number),
        references: [],
      });
    }
    expect(blobStates).toEqual(
      expect.arrayContaining([
        {
          blobId: blobB,
          state: "live",
          deleteAfter: null,
          references: expect.arrayContaining(["current_entry", "entry_version"]),
        },
      ]),
    );
  });

  it("does not create entry history for an initial create revision", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-initial-history"),
    );
    const entryId = testId("entry-initial-history");
    const blobId = crypto.randomUUID();

    await commitMutation(
      stub,
      session,
      await uploadBlock(token.token, {
        mutationId: testId("mutation-initial-history"),
        entryId,
        baseRevision: 0,
        blobId,
        body: "initial body",
        metadata: "meta-initial",
      }),
    );

    const historyCount = await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ count: number }>(
          "SELECT count(*) AS count FROM entry_versions WHERE entry_id = unhex(?, '-')",
          entryId,
        )
        .toArray()[0];
      return Number(row?.count ?? 0);
    });
    expect(historyCount).toBe(0);

    const history = await listEntryVersions(stub, session, {
      entryId,
      before: null,
      limit: 500,
    });
    expect(history.versions).toEqual([]);
    expect(history.hasMore).toBe(false);
  });

  it("keeps deleted entry blobs until before-delete history expires", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-delete-history"),
    );
    const entryId = testId("entry-delete-history");
    const blobId = crypto.randomUUID();

    await commitMutation(
      stub,
      session,
      await uploadBlock(token.token, {
        mutationId: testId("mutation-delete-history-create"),
        entryId,
        baseRevision: 0,
        blobId,
        body: "deleted body",
        metadata: "meta-create",
      }),
    );
    await commitMutation(stub, session, {
      mutationId: testId("mutation-delete-history-delete"),
      entryId,
      op: "delete",
      baseRevision: 1,
      contentRef: null,
      encryptedMetadata: envelope("meta-delete"),
    });

    const beforeExpiry = await runInDurableObject(stub, async (instance, state) => {
      await instance.runGc();
      const blob = state.storage.sql
        .exec<{ state: string; delete_after: number | null }>(
          "SELECT state, delete_after FROM blobs WHERE blob_id = unhex(?, '-')",
          blobId,
        )
        .toArray()[0];
      const version = state.storage.sql
        .exec<{ reason: string; blob_id: ArrayBuffer | null }>(
          "SELECT reason, blob_id FROM entry_versions WHERE entry_id = unhex(?, '-')",
          entryId,
        )
        .toArray()[0];
      return {
        blob: {
          state: blob?.state ?? null,
          deleteAfter: blob?.delete_after === null ? null : Number(blob?.delete_after),
        },
        version: { ...version, blob_id: version.blob_id && decodeId(version.blob_id) },
      };
    });
    expect(beforeExpiry.blob.state).toBe("live");
    expect(beforeExpiry.blob.deleteAfter).toBeNull();
    expect(beforeExpiry.version).toEqual({
      reason: "before_delete",
      blob_id: blobId,
    });

    const client = transferClient(apiRequest, token.token);
    const stillDownloadable = await client.direct(blobId, entryId, 1);
    expect(stillDownloadable.status).toBe(200);
    await stillDownloadable.arrayBuffer();

    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE entry_versions SET expires_at = ? WHERE blob_id = unhex(?, '-')",
        Date.now() - 1,
        blobId,
      );
      await instance.runGc();
      state.storage.sql.exec(
        "UPDATE blobs SET delete_after = ? WHERE blob_id = unhex(?, '-')",
        Date.now() - 1,
        blobId,
      );
      await instance.runGc();
    });

    const deleted = await client.direct(blobId, entryId, 1);
    expect(deleted.status).toBe(409);
  });

  it("closes access when history is purged and releases bytes only after R2 deletion", async () => {
    const { primary, stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-purge-history"),
    );
    const entryId = testId("entry-purge-history");
    const blobId = crypto.randomUUID();

    await commitMutation(
      stub,
      session,
      await uploadBlock(token.token, {
        mutationId: testId("mutation-purge-history-create"),
        entryId,
        baseRevision: 0,
        blobId,
        body: "purged body",
        metadata: "meta-create",
      }),
    );
    await commitMutation(stub, session, {
      mutationId: testId("mutation-purge-history-delete"),
      entryId,
      op: "delete",
      baseRevision: 1,
      contentRef: null,
      encryptedMetadata: envelope("meta-delete"),
    });

    const beforePurge = await runInDurableObject(stub, async (_instance, state) => {
      const storage = state.storage.sql
        .exec<{ storage_used_bytes: number }>(
          "SELECT storage_used_bytes FROM coordinator_state WHERE id = 1",
        )
        .toArray()[0];
      return Number(storage?.storage_used_bytes ?? 0);
    });
    expect(beforePurge).toBeGreaterThan(0);

    const purged = await purgeDeletedEntries(stub, session, [{ entryId, revision: 2 }]);
    expect(purged.message.results).toEqual([
      {
        status: "accepted",
        entryId,
      },
    ]);

    const listed = await listDeletedEntries(stub, session, {
      before: null,
      limit: 25,
    });
    expect(listed.entries.map((entry) => entry.entryId)).not.toContain(entryId);

    const afterPurge = await runInDurableObject(stub, async (_instance, state) => {
      const storage = state.storage.sql
        .exec<{ storage_used_bytes: number }>(
          "SELECT storage_used_bytes FROM coordinator_state WHERE id = 1",
        )
        .toArray()[0];
      const blob = state.storage.sql
        .exec<{ blob_id: ArrayBuffer }>(
          "SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')",
          blobId,
        )
        .toArray()[0];
      const versions = state.storage.sql
        .exec<{ count: number }>(
          "SELECT count(*) AS count FROM entry_versions WHERE entry_id = unhex(?, '-')",
          entryId,
        )
        .toArray()[0];
      const entry = state.storage.sql
        .exec<{ deleted: number; revision: number }>(
          "SELECT deleted, revision FROM entries WHERE entry_id = unhex(?, '-')",
          entryId,
        )
        .toArray()[0];
      return {
        storageUsedBytes: Number(storage?.storage_used_bytes ?? 0),
        hasBlob: !!blob,
        versionCount: Number(versions?.count ?? 0),
        entry,
      };
    });
    expect(afterPurge).toEqual({
      storageUsedBytes: beforePurge,
      hasBlob: true,
      versionCount: 0,
      entry: {
        deleted: 1,
        revision: 2,
      },
    });

    const client = transferClient(apiRequest, token.token);
    const deletedBlob = await client.direct(blobId, entryId, 1);
    expect(deletedBlob.status).toBe(409);
    const beforeGcObjects = await env.SYNC_BLOBS.list({ prefix: `${primary.vaultId}/` });
    expect(beforeGcObjects.objects.length).toBeGreaterThan(0);
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE blobs SET delete_after = 1 WHERE blob_id = unhex(?, '-')",
        blobId,
      );
      await instance.runGc();
      expect(
        state.storage.sql
          .exec("SELECT storage_used_bytes FROM coordinator_state WHERE id = 1")
          .one(),
      ).toEqual({ storage_used_bytes: 0 });
      expect(
        state.storage.sql
          .exec("SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')", blobId)
          .toArray(),
      ).toEqual([]);
    });
    const afterGcObjects = await env.SYNC_BLOBS.list({ prefix: `${primary.vaultId}/` });
    expect(afterGcObjects.objects).toEqual([]);
  });

  it("does not delete purged history blobs that are still pinned by another version", async () => {
    const { primary, stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-purge-shared-history"),
    );
    const blobId = crypto.randomUUID();

    await uploadBlob(primary.vaultId, token.token, blobId, "shared body");
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      const now = Date.now();
      const expiresAt = now + 24 * 60 * 60 * 1000;
      state.storage.sql.exec(
        "UPDATE blobs SET state = 'pending_delete', delete_after = ? WHERE blob_id = unhex(?, '-')",
        expiresAt,
        blobId,
      );
      let seq = 1;
      for (const entryId of [testId("entry-shared-a"), testId("entry-shared-b")]) {
        db.insert(entries)
          .values({
            entryId,
            revision: 2,
            blobId: null,
            encryptedMetadata: envelope(`meta-delete-${entryId}`),
            deleted: 1,
            updatedSeq: seq++,
            updatedAt: now,
            updatedByUserId: primary.userId,
            updatedByLocalVaultId: testId("local-vault-purge-shared-history"),
          })
          .run();
        db.insert(entryVersions)
          .values({
            versionId: testId(`version-${entryId}`),
            entryId,
            sourceRevision: 1,
            opType: "upsert",
            blobId,
            encryptedMetadata: envelope(`meta-create-${entryId}`),
            reason: "before_delete",
            bucketStartMs: null,
            capturedAt: now,
            expiresAt,
            createdByUserId: primary.userId,
            createdByLocalVaultId: testId("local-vault-purge-shared-history"),
          })
          .run();
      }
    });

    const purged = await purgeDeletedEntries(stub, session, [
      { entryId: testId("entry-shared-a"), revision: 2 },
    ]);
    expect(purged.message.results).toEqual([
      {
        status: "accepted",
        entryId: testId("entry-shared-a"),
      },
    ]);

    const stillDownloadable = await transferClient(apiRequest, token.token).direct(
      blobId,
      testId("entry-shared-b"),
      1,
    );
    expect(stillDownloadable.status).toBe(200);
    await stillDownloadable.arrayBuffer();

    const state = await runInDurableObject(stub, async (_instance, storageState) => {
      const versions = storageState.storage.sql
        .exec<{ entry_id: ArrayBuffer }>(
          "SELECT entry_id FROM entry_versions WHERE blob_id = unhex(?, '-') ORDER BY entry_id",
          blobId,
        )
        .toArray()
        .map((row) => decodeId(row.entry_id));
      const storage = storageState.storage.sql
        .exec<{ storage_used_bytes: number }>(
          "SELECT storage_used_bytes FROM coordinator_state WHERE id = 1",
        )
        .toArray()[0];
      const blob = storageState.storage.sql
        .exec<{ state: string }>("SELECT state FROM blobs WHERE blob_id = unhex(?, '-')", blobId)
        .toArray()[0];
      return {
        versions,
        storageUsedBytes: Number(storage?.storage_used_bytes ?? 0),
        blobState: blob?.state ?? null,
      };
    });
    expect(state.versions).toEqual([testId("entry-shared-b")]);
    expect(state.storageUsedBytes).toBeGreaterThan(0);
    expect(state.blobState).toBe("pending_delete");
  });

  it("returns per-entry failures when purging invalid deleted entries", async () => {
    const { primary, stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-purge-failures"),
    );

    const activeBlobId = crypto.randomUUID();
    await commitMutation(
      stub,
      session,
      await uploadBlock(token.token, {
        mutationId: testId("mutation-purge-active-create"),
        entryId: testId("entry-active"),
        baseRevision: 0,
        blobId: activeBlobId,
        body: "active body",
        metadata: "meta-active",
      }),
    );

    await initializeCoordinatorState(primary.vaultId);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      db.insert(entries)
        .values({
          entryId: testId("entry-no-history"),
          revision: 2,
          blobId: null,
          encryptedMetadata: "meta-no-history",
          deleted: 1,
          updatedSeq: 2,
          updatedAt: Date.now(),
          updatedByUserId: primary.userId,
          updatedByLocalVaultId: testId("local-vault-purge-failures"),
        })
        .run();
    });

    const purged = await purgeDeletedEntries(stub, session, [
      { entryId: testId("entry-missing"), revision: 1 },
      { entryId: testId("entry-active"), revision: 1 },
      { entryId: testId("entry-no-history"), revision: 1 },
      { entryId: testId("entry-no-history"), revision: 2 },
    ]);

    expect(purged.message.results).toEqual([
      expect.objectContaining({
        status: "rejected",
        entryId: testId("entry-missing"),
        code: "not_found",
      }),
      expect.objectContaining({
        status: "rejected",
        entryId: testId("entry-active"),
        code: "not_deleted",
      }),
      expect.objectContaining({
        status: "rejected",
        entryId: testId("entry-no-history"),
        code: "stale_revision",
        expectedRevision: 2,
      }),
      expect.objectContaining({
        status: "rejected",
        entryId: testId("entry-no-history"),
        code: "no_history",
      }),
    ]);
  });

  it("lists restorable deleted entries in retention-window pages", async () => {
    const { primary, stub, session } = await createAuthorizedSyncSession(
      testId("local-vault-deleted-list"),
    );
    const now = Date.now();
    const oldTimestamp = now - 25 * 60 * 60 * 1000;

    await initializeCoordinatorState(primary.vaultId);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      const insertDeletedEntry = (
        entryId: string,
        deletedAt: number,
        encryptedMetadata: string,
      ) => {
        db.insert(entries)
          .values({
            entryId,
            revision: 2,
            blobId: null,
            encryptedMetadata,
            deleted: 1,
            updatedSeq: deletedAt,
            updatedAt: deletedAt,
            updatedByUserId: primary.userId,
            updatedByLocalVaultId: testId("local-vault-deleted-list"),
          })
          .run();
      };
      const insertVersion = (
        entryId: string,
        versionId: string,
        blobId: string | null,
        capturedAt: number,
      ) => {
        db.insert(entryVersions)
          .values({
            versionId,
            entryId,
            sourceRevision: 1,
            opType: blobId ? "upsert" : "delete",
            blobId,
            encryptedMetadata: `history-${entryId}`,
            reason: "before_delete",
            bucketStartMs: null,
            capturedAt,
            expiresAt: capturedAt + 24 * 60 * 60 * 1000,
            createdByUserId: primary.userId,
            createdByLocalVaultId: testId("local-vault-deleted-list"),
          })
          .run();
      };

      insertDeletedEntry(testId("entry-a"), now + 300, testId("delete-a"));
      insertVersion(testId("entry-a"), testId("version-a"), testId("blob-a"), now);
      insertDeletedEntry(testId("entry-c"), now + 200, testId("delete-c"));
      insertVersion(testId("entry-c"), testId("version-c"), testId("blob-c"), now);
      insertDeletedEntry(testId("entry-b"), now + 200, testId("delete-b"));
      insertVersion(testId("entry-b"), testId("version-b"), testId("blob-b"), now);
      insertDeletedEntry(testId("entry-no-upsert"), now + 100, testId("delete-no-upsert"));
      insertVersion(testId("entry-no-upsert"), testId("version-no-upsert"), null, now);
      insertDeletedEntry(testId("entry-expired"), now + 50, testId("delete-expired"));
      insertVersion(
        testId("entry-expired"),
        testId("version-expired"),
        testId("blob-expired"),
        oldTimestamp,
      );

      for (let index = 0; index < 101; index += 1) {
        const entryId = testId(`entry-cap-${String(index).padStart(3, "0")}`);
        insertDeletedEntry(entryId, now - 1_000 - index, testId(`delete-cap-${index}`));
        insertVersion(entryId, testId(`version-cap-${index}`), testId(`blob-cap-${index}`), now);
      }
    });

    // Both entries have the same deletion timestamp. The larger UUID comes first.
    const [lower, higher] = [testId("entry-b"), testId("entry-c")].sort();
    const firstPage = await listDeletedEntries(stub, session, {
      before: null,
      limit: 2,
    });
    expect(firstPage.entries.map((entry) => entry.entryId)).toEqual([testId("entry-a"), higher]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextBefore).toEqual({
      deletedAt: now + 200,
      entryId: higher,
    });

    const secondPage = await listDeletedEntries(stub, session, {
      before: firstPage.nextBefore,
      limit: 2,
    });
    expect(secondPage.entries.map((entry) => entry.entryId)).toEqual([
      lower,
      testId("entry-cap-000"),
    ]);
    expect(
      secondPage.entries.some((entry) =>
        [testId("entry-no-upsert"), testId("entry-expired")].includes(entry.entryId),
      ),
    ).toBe(false);

    const capped = await listDeletedEntries(stub, session, {
      before: null,
      limit: 500,
    });
    expect(capped.entries).toHaveLength(100);
    expect(capped.hasMore).toBe(true);
  });

  it("retains sampled entry versions after older blobs are collected", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-checkpoints"),
    );
    const entryId = testId("entry-checkpoint");
    const blobIds: string[] = [];

    for (let revision = 1; revision <= 31; revision += 1) {
      const blobId = crypto.randomUUID();
      blobIds.push(blobId);
      await commitMutation(
        stub,
        session,
        await uploadBlock(token.token, {
          mutationId: testId(`mutation-checkpoint-${revision}`),
          entryId,
          baseRevision: revision - 1,
          blobId,
          body: `body-${revision}`,
          metadata: `meta-${revision}`,
        }),
      );
    }

    const collected = await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE blobs SET delete_after = 1 WHERE state = 'pending_delete'");
      await instance.runGc();
      const version = state.storage.sql
        .exec<{ source_revision: number; blob_id: ArrayBuffer | null; encrypted_metadata: string }>(
          "SELECT source_revision, blob_id, encrypted_metadata FROM entry_versions WHERE entry_id = unhex(?, '-')",
          entryId,
        )
        .toArray()[0];
      const readState = (blobId: string) =>
        state.storage.sql
          .exec<{ state: string }>("SELECT state FROM blobs WHERE blob_id = unhex(?, '-')", blobId)
          .toArray()[0]?.state;
      return {
        version: { ...version, blob_id: version.blob_id && decodeId(version.blob_id) },
        first: readState(blobIds[0]),
        previous: readState(blobIds[29]),
        current: readState(blobIds[30]),
      };
    });

    expect(collected.version).toEqual({
      source_revision: 2,
      blob_id: blobIds[1],
      encrypted_metadata: envelope("meta-2"),
    });
    expect(collected.first).toBeUndefined();
    expect(collected.previous).toBeUndefined();
    expect(collected.current).toBe("live");

    const history = await listEntryVersions(stub, session, {
      entryId,
      before: null,
      limit: 10,
    });
    const restored = await runInDurableObject(stub, (coordinator) =>
      coordinator.commitMutations(session, {
        type: "commit_mutations",
        requestId: "restore-checkpoint",
        mutations: [
          {
            mutationId: testId("mutation-checkpoint-restore"),
            entryId,
            versionId: history.versions[0].versionId,
            baseRevision: 31,
            op: "upsert",
            contentRef: { rootKind: "block", rootId: history.versions[0].blobId! },
            encryptedMetadata: envelope("meta-2-restored"),
          },
        ],
      }),
    );
    expect(restored.message.results).toMatchObject([
      {
        status: "accepted",
        entryId,
        restoredFromVersionId: history.versions[0].versionId,
        restoredFromRevision: 2,
        revision: 32,
      },
    ]);
  });

  it("limits entry history and restore to the last 1 day", async () => {
    const { primary, stub, session } = await createAuthorizedSyncSession(
      testId("local-vault-history-window"),
    );
    const now = Date.now();
    const oldTimestamp = now - 25 * 60 * 60 * 1000;

    await initializeCoordinatorState(primary.vaultId);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      db.insert(entries)
        .values({
          entryId: testId("entry-window"),
          revision: 2,
          blobId: null,
          encryptedMetadata: "meta-new",
          deleted: 0,
          updatedSeq: 2,
          updatedAt: now,
          updatedByUserId: primary.userId,
          updatedByLocalVaultId: testId("local-vault-window"),
        })
        .run();
      db.insert(entryVersions)
        .values({
          versionId: testId("window-old"),
          entryId: testId("entry-window"),
          sourceRevision: 1,
          opType: "upsert",
          blobId: null,
          encryptedMetadata: "meta-old",
          reason: "auto",
          bucketStartMs: oldTimestamp - (oldTimestamp % (5 * 60 * 1000)),
          capturedAt: oldTimestamp,
          expiresAt: oldTimestamp + 24 * 60 * 60 * 1000,
          createdByUserId: primary.userId,
          createdByLocalVaultId: testId("local-vault-window-old"),
        })
        .run();
      db.insert(entryVersions)
        .values({
          versionId: testId("window-new"),
          entryId: testId("entry-window"),
          sourceRevision: 2,
          opType: "upsert",
          blobId: null,
          encryptedMetadata: "meta-new",
          reason: "auto",
          bucketStartMs: now - (now % (5 * 60 * 1000)),
          capturedAt: now,
          expiresAt: now + 24 * 60 * 60 * 1000,
          createdByUserId: primary.userId,
          createdByLocalVaultId: testId("local-vault-window-new"),
        })
        .run();
    });

    const history = await listEntryVersions(stub, session, {
      entryId: testId("entry-window"),
      before: null,
      limit: 500,
    });
    expect(history.versions).toEqual([
      expect.objectContaining({
        sourceRevision: 2,
        blobId: null,
        encryptedMetadata: "meta-new",
        op: "upsert",
      }),
    ]);

    const expiredRestore = await runInDurableObject(stub, (coordinator) =>
      coordinator.commitMutations(session, {
        type: "commit_mutations",
        requestId: "restore-expired",
        mutations: [
          {
            mutationId: testId("mutation-window-restore"),
            entryId: testId("entry-window"),
            versionId: testId("window-old"),
            baseRevision: 2,
            op: "upsert",
            contentRef: { rootKind: "block", rootId: testId("blob-old") },
            encryptedMetadata: envelope("meta-old-restored"),
          },
        ],
      }),
    );
    expect(expiredRestore.message.results).toMatchObject([
      { status: "rejected", code: "not_found" },
    ]);

    await runInDurableObject(stub, async (instance, state) => {
      await instance.runGc();
      const rows = state.storage.sql
        .exec<{ version_id: ArrayBuffer }>(
          "SELECT version_id FROM entry_versions ORDER BY version_id ASC",
        )
        .toArray();
      expect(rows.map((row) => decodeId(row.version_id))).toEqual([testId("window-new")]);
    });
  });
});
