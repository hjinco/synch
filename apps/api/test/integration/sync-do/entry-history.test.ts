import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it } from "bun:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import * as schema from "../../../src/server/db/do";
import { decodeId } from "../../../src/server/db/do/uuid";
import { SqliteCoordinatorUnitOfWork } from "../../../src/server/engine/adapters/sqlite/unit-of-work";
import { expectStatus, initializeCoordinatorState } from "../../helpers/cloudflare/api";
import { testId } from "../../helpers/uuid";
import {
	commitMutation,
	createAuthorizedSyncSession,
	createStagedSyncSession,
	createSyncSession,
	listDeletedEntries,
	listEntryVersions,
	purgeDeletedEntries,
	restoreEntryVersion,
} from "./helpers";

const { entries, entryVersions } = schema;
const DAY = 24 * 60 * 60 * 1000;

function blobState(sql: SqlStorage, blobId: string) {
	return sql.exec<{ state: string; deleteAfter: number | null }>(
		"SELECT state, delete_after AS deleteAfter FROM blobs WHERE blob_id = unhex(?, '-')", blobId,
	).toArray()[0];
}

function blobReferences(sql: SqlStorage, blobId: string) {
	return sql.exec<{ source: string }>(`
		SELECT 'current_entry' AS source FROM entries WHERE blob_id = unhex(?, '-')
		UNION
		SELECT 'entry_version' AS source FROM entry_versions WHERE blob_id = unhex(?, '-')
		ORDER BY source
	`, blobId, blobId).toArray().map(row => row.source);
}

function storageUsed(sql: SqlStorage) {
	return sql.exec<{ bytes: number }>("SELECT storage_used_bytes AS bytes FROM coordinator_state WHERE id = 1").one().bytes;
}

function versionCount(sql: SqlStorage, entryId: string) {
	return sql.exec<{ count: number }>(
		"SELECT count(*) AS count FROM entry_versions WHERE entry_id = unhex(?, '-')", entryId,
	).one().count;
}

async function createAndDeleteEntry(
	{ stub, session, blobId }: Awaited<ReturnType<typeof createStagedSyncSession>>,
	entryId: string,
) {
	await commitMutation(stub, session, {
		mutationId: crypto.randomUUID(), entryId, op: "upsert", baseRevision: 0,
		blobId, encryptedMetadata: `meta-create-${entryId}`,
	});
	await commitMutation(stub, session, {
		mutationId: crypto.randomUUID(), entryId, op: "delete", baseRevision: 1,
		blobId: null, encryptedMetadata: `meta-delete-${entryId}`,
	});
}

describe("sync durable object entry history integration", () => {
	it("seeks past equal timestamps in deleted entries and version history using binary UUIDs", async () => {
		const stub = env.SYNC_COORDINATOR.getByName(crypto.randomUUID());
		await runInDurableObject(stub, (_instance, state) => {
			const { sql } = state.storage;
			const statements: { query: string; params: unknown[] }[] = [];
			const db = drizzle(state.storage, {
				schema, logger: { logQuery: (query, params) => statements.push({ query, params }) },
			});
			const { stores } = new SqliteCoordinatorUnitOfWork({
				db, exec: (query, ...params) => sql.exec(query, ...params),
			});
			const ids = Array.from({ length: 4 }, () => crypto.randomUUID()).sort();
			const shared = crypto.randomUUID();
			for (const [i, id] of ids.entries()) {
				const at = i === 3 ? 99 : 100;
				stores.entries.upsertEntry({
					entryId: id, revision: 2, blobId: null, deleted: true, updatedAt: at, updatedSeq: i + 1,
					encryptedMetadata: "encrypted", updatedByUserId: "user", updatedByLocalVaultId: shared, lastMutationId: null,
				});
				for (const entryId of [id, shared]) {
					stores.versions.insertEntryVersion({
						entryId, versionId: entryId === shared ? id : crypto.randomUUID(), sourceRevision: i + 1,
						opType: "upsert", blobId: id, encryptedMetadata: "encrypted", reason: "before_delete",
						bucketStartMs: null, createdAt: at, expiresAt: 200, createdByUserId: "user", createdByLocalVaultId: shared,
					});
				}
			}
			statements.length = 0;
			const deleted = stores.entries.listDeletedEntries({ deletedAt: 100, entryId: ids[1] }, 101, 10);
			const history = stores.versions.listEntryVersions(shared, { capturedAt: 100, versionId: ids[1] }, 101, 10);
			expect(deleted.map(row => row.entryId)).toEqual([ids[0], ids[3]]);
			expect(history.map(row => row.versionId)).toEqual([ids[0], ids[3]]);
			const plan = statements.flatMap(({ query, params }) =>
				sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray()
			).map(row => row.detail).join("\n");
			expect(plan).toMatch(/SEARCH entries USING INDEX idx_entries_deleted_updated .*updated_at,entry_id/);
			expect(plan).toMatch(/SEARCH entry_versions USING INDEX idx_entry_versions_entry_captured_at .*captured_at,version_id/);
			expect(plan).not.toContain("USE TEMP B-TREE");
		});
	});

	it("starts history on the second revision and restores a client-selected version", async () => {
		const { stub, session, blobs, blobId: blobA } = await createStagedSyncSession(testId("history"), "body-a");
		const entryId = testId("entry-history");
		const history = (limit = 500) => listEntryVersions(stub, session, { entryId, before: null, limit });
		await commitMutation(stub, session, {
			mutationId: testId("mutation-history-a"), entryId, op: "upsert", baseRevision: 0,
			blobId: blobA, encryptedMetadata: "meta-a",
		});
		await runInDurableObject(stub, (_, state) => {
			expect(versionCount(state.storage.sql, entryId)).toBe(0);
		});
		expect(await history()).toMatchObject({ versions: [], hasMore: false });

		const blobB = crypto.randomUUID();
		await expectStatus(blobs.put(blobB, "body-b"), 201);
		await commitMutation(stub, session, {
			mutationId: testId("mutation-history-b"), entryId, op: "upsert", baseRevision: 1,
			blobId: blobB, encryptedMetadata: "meta-b",
		});

		await runInDurableObject(stub, (_, state) => {
			const { sql } = state.storage;
			const original = blobState(sql, blobA);
			expect(original).toEqual({ state: "pending_delete", deleteAfter: expect.any(Number) });
			expect(original.deleteAfter).toBeLessThanOrEqual(Date.now());
			expect(blobReferences(sql, blobA)).toEqual([]);
		});
		const listed = await history();
		expect(listed).toMatchObject({
			entryId, hasMore: false, nextBefore: null,
			versions: [{ sourceRevision: 2, blobId: blobB, encryptedMetadata: "meta-b", reason: "auto" }],
		});
		const { versionId, op, blobId } = listed.versions[0];
		const restore = { entryId, versionId, baseRevision: 2, op, blobId, encryptedMetadata: "meta-b-restored" };
		await expect(restoreEntryVersion(stub, session, { ...restore, baseRevision: 1 }))
			.rejects.toMatchObject({ status: 409, message: "expected base revision 2 but received 1" });
		await expect(restoreEntryVersion(stub, session, { ...restore, op: "delete", blobId: null }))
			.rejects.toMatchObject({ status: 409, message: "restore payload does not match the requested version" });
		const restored = await restoreEntryVersion(stub, session, restore);
		expect(restored.message).toMatchObject({
			type: "entry_version_restored", entryId, restoredFromVersionId: versionId, restoredFromRevision: 2, revision: 3,
		});

		const page = await history(1);
		expect(page).toMatchObject({ versions: [{ reason: "before_restore" }], hasMore: true });
		expect(page.nextBefore).not.toBeNull();
		await runInDurableObject(stub, (_, state) => {
			const { sql } = state.storage;
			const row = sql.exec<{ revision: number; blob_id: ArrayBuffer; encrypted_metadata: string }>(
				"SELECT revision, blob_id, encrypted_metadata FROM entries WHERE entry_id = unhex(?, '-')", entryId,
			).one();
			expect({ ...row, blob_id: decodeId(row.blob_id) }).toEqual({
				revision: 3, blob_id: blobB, encrypted_metadata: "meta-b-restored",
			});
			// The alarm may already have collected the first blob.
			const original = blobState(sql, blobA);
			if (original) expect(original).toEqual({ state: "pending_delete", deleteAfter: expect.any(Number) });
			expect(blobReferences(sql, blobA)).toEqual([]);
			expect(blobState(sql, blobB)).toEqual({ state: "live", deleteAfter: null });
			expect(blobReferences(sql, blobB)).toEqual(["current_entry", "entry_version"]);
		});
	});

	it("keeps deleted entry blobs until before-delete history expires", async () => {
		const fixture = await createStagedSyncSession(testId("delete-history"), "deleted body");
		const { stub, blobs, blobId } = fixture;
		const entryId = testId("entry-delete-history");
		await createAndDeleteEntry(fixture, entryId);
		await runInDurableObject(stub, async (instance, state) => {
			await instance.runGc();
			const { sql } = state.storage;
			const blob = blobState(sql, blobId);
			expect(blob.state).toBe("pending_delete");
			expect(blob.deleteAfter).toBeGreaterThan(Date.now());
			const version = sql.exec<{ reason: string; blob_id: ArrayBuffer }>(
				"SELECT reason, blob_id FROM entry_versions WHERE entry_id = unhex(?, '-')", entryId,
			).one();
			expect(version.reason).toBe("before_delete");
			expect(decodeId(version.blob_id)).toBe(blobId);
		});
		const retained = await expectStatus(blobs.get(blobId), 200);
		expect(await retained.text()).toBe("deleted body");

		await runInDurableObject(stub, async (instance, state) => {
			state.storage.sql.exec(
				"UPDATE entry_versions SET expires_at = ? WHERE blob_id = unhex(?, '-')", Date.now() - 1, blobId,
			);
			await instance.runGc();
		});
		await expectStatus(blobs.get(blobId), 404);
	});

	it("closes access when history is purged and releases bytes only after R2 deletion", async () => {
		const fixture = await createStagedSyncSession(testId("purge-history"), "purged body");
		const { primary, stub, session, blobs, blobId } = fixture;
		const entryId = testId("entry-purge-history");
		await createAndDeleteEntry(fixture, entryId);
		const beforePurge = await runInDurableObject(stub, (_, state) => storageUsed(state.storage.sql));
		expect(beforePurge).toBeGreaterThan(0);

		const purged = await purgeDeletedEntries(stub, session, [{ entryId, revision: 2 }]);
		expect(purged.message.results).toEqual([{ status: "accepted", entryId }]);
		const listed = await listDeletedEntries(stub, session, { before: null, limit: 25 });
		expect(listed.entries).toEqual([]);
		await runInDurableObject(stub, (_, state) => {
			const { sql } = state.storage;
			expect(storageUsed(sql)).toBe(beforePurge);
			expect(blobState(sql, blobId)).toBeDefined();
			expect(versionCount(sql, entryId)).toBe(0);
			expect(sql.exec("SELECT deleted, revision FROM entries WHERE entry_id = unhex(?, '-')", entryId).one())
				.toEqual({ deleted: 1, revision: 2 });
		});
		await expectStatus(blobs.get(blobId), 404);
		const key = `${primary.vaultId}/${blobId}`;
		expect(await env.SYNC_BLOBS.head(key)).not.toBeNull();
		await runInDurableObject(stub, async (instance, state) => {
			await instance.runGc();
			expect(storageUsed(state.storage.sql)).toBe(0);
			expect(blobState(state.storage.sql, blobId)).toBeUndefined();
		});
		expect(await env.SYNC_BLOBS.head(key)).toBeNull();
		await expectStatus(blobs.put(blobId, "test"), 201);
		const stored = await env.SYNC_BLOBS.get(key);
		expect(await stored?.text()).toBe("test");
	});

	it("does not delete purged history blobs that are still pinned by another version", async () => {
		const fixture = await createStagedSyncSession(testId("shared-history"), "shared body");
		const { stub, session, blobs, blobId } = fixture;
		const first = testId("entry-shared-a");
		const second = testId("entry-shared-b");
		await createAndDeleteEntry(fixture, first);
		await createAndDeleteEntry(fixture, second);

		const purged = await purgeDeletedEntries(stub, session, [{ entryId: first, revision: 2 }]);
		expect(purged.message.results).toEqual([{ status: "accepted", entryId: first }]);
		const retained = await expectStatus(blobs.get(blobId), 200);
		expect(await retained.text()).toBe("shared body");
		await runInDurableObject(stub, (_, state) => {
			const { sql } = state.storage;
			const version = sql.exec<{ entry_id: ArrayBuffer }>(
				"SELECT entry_id FROM entry_versions WHERE blob_id = unhex(?, '-')", blobId,
			).one();
			expect(decodeId(version.entry_id)).toBe(second);
			expect(storageUsed(sql)).toBeGreaterThan(0);
			expect(blobState(sql, blobId).state).toBe("pending_delete");
		});
	});

	it("returns per-entry failures when purging invalid deleted entries", async () => {
		const { primary, stub, session, blobId } = await createStagedSyncSession(testId("purge-failures"), "active body");
		await commitMutation(stub, session, {
			mutationId: testId("mutation-purge-active-create"), entryId: testId("entry-active"), op: "upsert",
			baseRevision: 0, blobId, encryptedMetadata: "meta-active",
		});
		await runInDurableObject(stub, async (_instance, state) => {
			const db = drizzle(state.storage);
			db.insert(entries).values({
				entryId: testId("entry-no-history"),
				revision: 2,
				blobId: null,
				encryptedMetadata: "meta-no-history",
				deleted: 1,
				updatedSeq: 2,
				updatedAt: Date.now(),
				updatedByUserId: primary.userId,
				updatedByLocalVaultId: session.localVaultId,
			}).run();
		});

		const purged = await purgeDeletedEntries(stub, session, [
			{ entryId: testId("entry-missing"), revision: 1 },
			{ entryId: testId("entry-active"), revision: 1 },
			{ entryId: testId("entry-no-history"), revision: 1 },
			{ entryId: testId("entry-no-history"), revision: 2 },
		]);

		expect(purged.message.results).toMatchObject([
			{ status: "rejected", entryId: testId("entry-missing"), code: "not_found" },
			{ status: "rejected", entryId: testId("entry-active"), code: "not_deleted" },
			{ status: "rejected", entryId: testId("entry-no-history"), code: "stale_revision", expectedRevision: 2 },
			{ status: "rejected", entryId: testId("entry-no-history"), code: "no_history" },
		]);
	});

	it("lists only restorable deleted entries and caps pages at 100", async () => {
		const { primary, stub, session } = await createSyncSession(testId("deleted-list"));
		const now = Date.now();
		await initializeCoordinatorState(primary.vaultId);
		await runInDurableObject(stub, (_, state) => {
			const db = drizzle(state.storage);
			function addDeleted(label: string, deletedAt: number, blobId: string | null = testId(`blob-${label}`), capturedAt = now) {
				const entryId = testId(`entry-${label}`);
				db.insert(entries).values({
					entryId, revision: 2, blobId: null, deleted: 1, encryptedMetadata: testId(`delete-${label}`),
					updatedSeq: deletedAt, updatedAt: deletedAt,
					updatedByUserId: session.userId, updatedByLocalVaultId: session.localVaultId,
				}).run();
				db.insert(entryVersions).values({
					entryId, versionId: testId(`version-${label}`), sourceRevision: 1, opType: blobId ? "upsert" : "delete",
					blobId, encryptedMetadata: `history-${entryId}`, reason: "before_delete", bucketStartMs: null,
					capturedAt, expiresAt: capturedAt + DAY,
					createdByUserId: session.userId, createdByLocalVaultId: session.localVaultId,
				}).run();
			}

			addDeleted("a", now + 300);
			addDeleted("c", now + 200);
			addDeleted("b", now + 200);
			addDeleted("no-upsert", now + 100, null);
			addDeleted("expired", now + 50, testId("blob-expired"), now - DAY - 3_600_000);
			for (let i = 0; i < 101; i++) addDeleted(`cap-${String(i).padStart(3, "0")}`, now - 1_000 - i);
		});

		// Equal deletion timestamps are ordered by descending UUID.
		const [lower, higher] = [testId("entry-b"), testId("entry-c")].sort();
		const first = await listDeletedEntries(stub, session, { before: null, limit: 2 });
		expect(first).toMatchObject({
			entries: [{ entryId: testId("entry-a") }, { entryId: higher }],
			hasMore: true, nextBefore: { deletedAt: now + 200, entryId: higher },
		});
		const second = await listDeletedEntries(stub, session, { before: first.nextBefore, limit: 2 });
		expect(second.entries.map(entry => entry.entryId)).toEqual([lower, testId("entry-cap-000")]);

		const capped = await listDeletedEntries(stub, session, { before: null, limit: 500 });
		expect(capped.entries).toHaveLength(100);
		expect(capped.hasMore).toBe(true);
		const ids = capped.entries.map(entry => entry.entryId);
		expect(ids).not.toContain(testId("entry-no-upsert"));
		expect(ids).not.toContain(testId("entry-expired"));
	});

	it("retains sampled entry versions after older blobs are collected", async () => {
		const { primary, stub, session, blobs } = await createAuthorizedSyncSession(testId("checkpoints"));
		await initializeCoordinatorState(primary.vaultId);
		const entryId = testId("entry-checkpoint");
		const blob = (revision: number) => testId(`checkpoint-blob-${revision}`);
		for (let revision = 1; revision <= 31; revision++) {
			const blobId = blob(revision);
			await expectStatus(blobs.put(blobId, `body-${revision}`), 201);
			await commitMutation(stub, session, {
				mutationId: testId(`mutation-checkpoint-${revision}`), entryId, op: "upsert", baseRevision: revision - 1,
				blobId, encryptedMetadata: `meta-${revision}`,
			});
		}

		await runInDurableObject(stub, async (instance, state) => {
			await instance.runGc();
			const { sql } = state.storage;
			const version = sql.exec<{ source_revision: number; blob_id: ArrayBuffer; encrypted_metadata: string }>(
				"SELECT source_revision, blob_id, encrypted_metadata FROM entry_versions WHERE entry_id = unhex(?, '-')", entryId,
			).one();
			expect({ ...version, blob_id: decodeId(version.blob_id) }).toEqual({
				source_revision: 2, blob_id: blob(2), encrypted_metadata: "meta-2",
			});
			expect(blobState(sql, blob(1))).toBeUndefined();
			expect(blobState(sql, blob(30))).toBeUndefined();
			expect(blobState(sql, blob(31)).state).toBe("live");
		});

		const history = await listEntryVersions(stub, session, { entryId, before: null, limit: 10 });
		const { versionId, op, blobId } = history.versions[0];
		const restored = await restoreEntryVersion(stub, session, {
			entryId, versionId, baseRevision: 31, op, blobId, encryptedMetadata: "meta-2-restored",
		});
		expect(restored.message).toMatchObject({
			type: "entry_version_restored", entryId, restoredFromVersionId: versionId, restoredFromRevision: 2, revision: 32,
		});
	});

	it("limits entry history and restore to the last day", async () => {
		const { primary, stub, session } = await createSyncSession(testId("history-window"));
		const entryId = testId("entry-window");
		const now = Date.now();
		await initializeCoordinatorState(primary.vaultId);
		await runInDurableObject(stub, (_, state) => {
			const db = drizzle(state.storage);
			db.insert(entries).values({
				entryId, revision: 2, blobId: null, encryptedMetadata: "meta-new", deleted: 0, updatedSeq: 2, updatedAt: now,
				updatedByUserId: primary.userId, updatedByLocalVaultId: testId("local-vault-window"),
			}).run();
			for (const [label, sourceRevision, capturedAt] of [["old", 1, now - DAY - 3_600_000], ["new", 2, now]] as const) {
				db.insert(entryVersions).values({
					versionId: testId(`window-${label}`), entryId, sourceRevision, opType: "upsert", blobId: null,
					encryptedMetadata: `meta-${label}`, reason: "auto", bucketStartMs: capturedAt - (capturedAt % 300_000),
					capturedAt, expiresAt: capturedAt + DAY,
					createdByUserId: primary.userId, createdByLocalVaultId: testId(`local-vault-window-${label}`),
				}).run();
			}
		});

		const history = await listEntryVersions(stub, session, { entryId, before: null, limit: 500 });
		expect(history.versions).toMatchObject([
			{ sourceRevision: 2, blobId: null, encryptedMetadata: "meta-new", op: "upsert" },
		]);
		await expect(restoreEntryVersion(stub, session, {
			entryId, versionId: testId("window-old"), baseRevision: 2,
			op: "upsert", blobId: null, encryptedMetadata: "meta-old-restored",
		})).rejects.toMatchObject({ status: 404 });

		await runInDurableObject(stub, async (instance, state) => {
			await instance.runGc();
			const row = state.storage.sql.exec<{ version_id: ArrayBuffer }>("SELECT version_id FROM entry_versions").one();
			expect(decodeId(row.version_id)).toBe(testId("window-new"));
		});
	});
});
