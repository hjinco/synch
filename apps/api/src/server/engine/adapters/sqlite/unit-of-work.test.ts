import { gcWindow } from "../../domain/gc/planner";
import { Buffer } from "node:buffer";
import { block, objectFixture } from "../../../../../test/helpers/v3/objects";
import { testId } from "../../../../../test/helpers/uuid";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as schema from "../../../db/do";
import { V3_DELETE_GRACE_MS } from "../../domain/gc/policy";
import { V3_UPLOAD_IDLE_MS } from "../../domain/blobs/v3-objects";
import type { EntryVersionRecord, CommittedEntry } from "../../domain/replication/revision";
import { claimForDeletion, settleDeletion } from "../../application/gc/accounting";
import { purgeEntryHistory } from "../../application/blobs/lifecycle";
import { SqliteCoordinatorUnitOfWork } from "./unit-of-work";
import { stageBlobForTest } from "../../../../../test/helpers/coordinator/fixtures";
import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
	testSession,
} from "../../../../../test/helpers/coordinator/sqlite";

afterEach(closeAllTestSqliteCoordinators);
const entry: CommittedEntry = {
	entryId: testId("entry"),
	revision: 1,
	blobId: testId("blob"),
	encryptedMetadata: "ciphertext",
	deleted: false,
	updatedSeq: 1,
	updatedAt: 100,
	updatedByUserId: "user",
	updatedByLocalVaultId: testId("local"),
	lastMutationId: testId("m1"),
};
const version: EntryVersionRecord = {
	versionId: testId("version"),
	entryId: testId("entry"),
	sourceRevision: 1,
	opType: "upsert",
	blobId: testId("blob"),
	encryptedMetadata: "ciphertext",
	reason: "auto",
	bucketStartMs: 0,
	createdAt: 100,
	expiresAt: 1000,
	createdByUserId: "user",
	createdByLocalVaultId: testId("local"),
};

type TestCoordinator = Awaited<ReturnType<typeof createSqliteCoordinator>>;

function traceQueries(sqlite: TestCoordinator["sqlite"], handle: TestCoordinator["handle"]) {
	const statements: { query: string; params: unknown[] }[] = [];
	const db = drizzle(sqlite, {
		schema,
		logger: { logQuery: (query, params) => statements.push({ query, params }) },
	});
	const work = new SqliteCoordinatorUnitOfWork({
		db,
		exec(query, ...params) {
			statements.push({ query, params });
			return handle.exec(query, ...params);
		},
	});
	function queryPlan() {
		const plan = statements.flatMap(({ query, params }) =>
			handle.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray());
		return plan.map(row => row.detail).join("\n");
	}
	return { work, statements, queryPlan };
}

describe("coordinator unit of work", () => {
	it("shares writes with reads across stores and rolls every table back on failure", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		const failure = new Error("injected failure");
		expect(() =>
			unitOfWork.run((stores) => {
				stores.blobs.persistStage(testId("blob"), {
					sizeBytes: 10,
					now: 100,
					deleteAfter: 200,
				});
				stores.state.adjustStorageUsedBytes(10);
				stores.entries.upsertEntry(entry);
				stores.versions.insertEntryVersion(version);
				stores.state.saveCommit(1, 100);
				stores.connections.recordLocalVaultConnection("user", testId("local"), 100);
				expect(stores.entries.listEntryStates(0, 1, null, 10)).toHaveLength(1);
				expect(
					stores.versions.listEntryVersions(testId("entry"), null, 0, 10),
				).toHaveLength(1);
				expect(stores.blobReferences.read(testId("blob"), 100)).toEqual({
					hasCurrentReference: true,
					hasRetainedHistory: true,
				});
				throw failure;
			}),
		).toThrow(failure);
		expect(unitOfWork.stores.blobs.readBlob(testId("blob"))).toBeNull();
		expect(unitOfWork.stores.entries.readEntry(testId("entry"))).toBeNull();
		expect(
			unitOfWork.stores.versions.listEntryVersions(testId("entry"), null, 0, 10),
		).toEqual([]);
		expect(unitOfWork.stores.state.currentCursor()).toBe(0);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(0);
	});

	it("counts repeated staging once and preserves the original staging age", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, testId("blob"), 10, 100, 200);
		stageBlobForTest(unitOfWork, testId("blob"), 10, 150, 250);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(10);
		expect(unitOfWork.stores.blobs.readBlob(testId("blob"))).toMatchObject({
			createdAt: 100,
			lastUploadedAt: 150,
			deleteAfter: 250,
		});
	});

	it("rolls back a mutation batch when persistence fails after an accepted sibling", async () => {
		const { unitOfWork, handle, commitEntries } =
			await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, testId("blob"), 10, Date.now(), Date.now() + 1000);
		handle.exec(`CREATE TRIGGER fail_second_entry BEFORE INSERT ON entries
   WHEN NEW.entry_id = unhex('${testId("entry-2")}', '-') BEGIN SELECT RAISE(ABORT, 'second entry write failed'); END`);
		await expect(
			commitEntries(testSession(), {
				mutations: [testId("entry-1"), testId("entry-2")].map((entryId) => ({
					entryId,
					mutationId: entryId,
					op: "upsert" as const,
					baseRevision: 0,
					blobId: testId("blob"),
					encryptedMetadata: "ciphertext",
				})),
			}),
		).rejects.toThrow("second entry write failed");
		expect(unitOfWork.stores.state.currentCursor()).toBe(0);
		expect(unitOfWork.stores.entries.readEntry(testId("entry-1"))).toBeNull();
		expect(
			unitOfWork.stores.versions.listEntryVersions(testId("entry-1"), null, 0, 10),
		).toEqual([]);
		expect(unitOfWork.stores.blobs.readBlob(testId("blob"))?.state).toBe("staged");
	});

	it("retires a purged entry's blobs in one indexed update without disturbing other states", async () => {
		const { unitOfWork, sqlite, handle } = await createSqliteCoordinator();
		const states = ["live", "pending_delete", "staged", "deleting"] as const;
		unitOfWork.run(({ blobs, versions }) => {
			for (const state of states) {
				const blobId = testId(state);
				blobs.persistStage(blobId, { now: 100, sizeBytes: 1, deleteAfter: 1000 });
				blobs.updateState(blobId, state, state === "live" ? null : 1000);
				expect(versions.insertEntryVersion({
					...version, blobId, versionId: testId("version-" + state), bucketStartMs: null,
				})).toBe(true);
			}
		});
		const { work, statements, queryPlan } = traceQueries(sqlite, handle);
		work.run(stores => purgeEntryHistory(stores, version.entryId, 200));
		const { blobs, versions } = unitOfWork.stores;
		for (const state of states) {
			const expected = state === "staged" || state === "deleting"
				? { state, deleteAfter: 1000 }
				: { state: "pending_delete", deleteAfter: 200 };
			expect(blobs.readBlob(testId(state))).toMatchObject(expected);
		}
		expect(versions.listEntryVersions(version.entryId, null, 200, 10)).toEqual([]);

		expect(statements.map(({ query }) => query)).toEqual([
			expect.stringMatching(/^\s*update\b/i),
			expect.stringMatching(/^\s*delete\b/i),
		]);
		const details = queryPlan();
		expect(details).toMatch(/SEARCH blobs USING .*\(blob_id=\?\)/);
		expect(details).toContain("idx_entries_blob_id");
		expect(details).toContain("idx_entry_versions_blob_expires_at");
		expect(details).not.toMatch(/SCAN (entries|entry_versions|blobs)\b/);
	});

	it.each(["forward", "reverse"])("breaks expiry ties before limiting GC pages (%s inserts)", async order => {
		const { sqlite, handle, unitOfWork } = await createSqliteCoordinator();
		const ids = Array.from({ length: 103 }, (_, i) => testId(`tie-${i}`)).sort();
		const states = ["staged", "pending_delete", "deleting"] as const;
		const rows = [...ids.entries()];
		if (order === "reverse") rows.reverse();
		unitOfWork.run(({ blobs, versions }) => {
			for (const [i, id] of rows) {
				blobs.persistStage(id, { now: 1, sizeBytes: 1, deleteAfter: 200 });
				blobs.updateState(id, states[i % states.length], 200);
				versions.insertEntryVersion({ ...version, versionId: id, entryId: id, blobId: null, expiresAt: 200 });
			}
		});
		const { work, queryPlan } = traceQueries(sqlite, handle);
		work.run(({ gc, versions }) => {
			expect(gc.dueBlobIds(200, 100, 200)).toEqual(ids.slice(0, 100));
			versions.expireEntryVersions(200, 100);
		});
		expect(handle.db.select().from(schema.entryVersions).all().map(row => row.versionId).sort()).toEqual(ids.slice(100));
		expect(queryPlan()).not.toContain("USE TEMP B-TREE");
	});

	it("uses bounded index reads to expire transfers and detach a batch of shared parents", async () => {
		const { sqlite, handle } = await createSqliteCoordinator();
		const { start } = objectFixture(handle, { now: () => 100 });
		const roots = Array.from({ length: 90 }, (_, i) => testId(`parent-${i}`));
		const child = testId("shared-block");
		for (const root of roots) {
			const upload = start(root, "block", 1);
			upload.attach(root, [block(child, root === roots[0] ? "new" : "reuse")]);
			if (root === roots[0]) upload.confirm(child);
		}
		const { work, statements, queryPlan } = traceQueries(sqlite, handle);
		work.run(stores => {
			const now = 100 + V3_UPLOAD_IDLE_MS;
			stores.gc.expireTransfers(now, 100);
			const ids = stores.gc.dueBlobIds(now, 100, now);
			const claims = claimForDeletion(stores, ids, id => id, now, gcWindow("idle", now));
			expect(claims).toHaveLength(90);
			expect(settleDeletion(stores, claims)).toHaveLength(90);
		});
		expect(statements.filter(({ query }) => /DELETE FROM object_members/i.test(query))).toHaveLength(1);
		expect(Math.max(...statements.map(s => s.params.length))).toBeLessThanOrEqual(100);
		const details = queryPlan();
		expect(details).toContain("idx_transfer_ttl");
		expect(details).toContain("idx_one_writer");
		expect(details).toContain("idx_read_transfer_root");
		expect(details).toContain("idx_members_child");
		expect(details).toContain("idx_receipt_expiry");
		expect(details).toMatch(/SEARCH object_members USING PRIMARY KEY .parent_id=/);
		expect(details).not.toMatch(/SCAN (entries|entry_versions|blobs|object_members|transfers|mutation_receipts)\b/);
	});

	it("expires transfers and receipts in bounded passes without retiring a sealed upload early", async () => {
		const { handle } = await createSqliteCoordinator();
		const { start, read, work } = objectFixture(handle, { now: () => 100 });
		const rootId = testId("sealed");
		const uploadExpiry = 100 + V3_UPLOAD_IDLE_MS;
		start(rootId, null, 0).confirm(rootId);
		const { db } = handle;
		const { mutationReceipts, transfers } = schema;
		const leaseIds = Array.from({ length: 101 }, (_, i) => testId(`lease-${i}`)).sort();
		work.run(() => {
			for (const [i, id] of leaseIds.toReversed().entries()) {
				const identity = { userId: "user", localVaultId: testId("device"), entryId: testId("entry") };
				db.insert(transfers).values({
					...identity, transferId: id, rootId, phase: "open", direction: "read", expiresAt: 200,
				}).run();
				db.insert(mutationReceipts).values({
					...identity, mutationId: id, revision: 1, cursor: i + 1,
					requestHash: Buffer.alloc(32), expiresAt: 200,
				}).run();
			}
		});
		const expire = (now: number, retiredAt = now) => work.run(({ gc }) => {
			gc.expireTransfers(now, 100, retiredAt);
			return gc.nextDeadline(now);
		});
		expect(expire(199)).toBe(200);
		const expired = work.run(({ gc }) => gc.expireTransfers(200, 100));
		expect(expired.map(row => row.transferId)).toEqual(leaseIds.slice(0, 100));
		expect(work.stores.gc.nextDeadline(200)).toBe(200);
		expect(db.select().from(transfers).all()).toHaveLength(2);
		expect(db.select().from(mutationReceipts).all()).toMatchObject([{ mutationId: leaseIds[100] }]);
		expect(expire(200)).toBe(uploadExpiry);
		expect(db.select().from(transfers).all()).toMatchObject([{ rootId, phase: "sealed" }]);
		expect(db.select().from(mutationReceipts).all()).toEqual([]);
		expect(read(rootId)?.state).toBe("live");
		expect(expire(uploadExpiry, uploadExpiry + 500)).toBe(uploadExpiry + 500 + V3_DELETE_GRACE_MS);
		expect(read(rootId)?.state).toBe("pending_delete");
	});

	it("inserts a full declaration in bounded groups and preserves every edge", async () => {
		const { sqlite, handle } = await createSqliteCoordinator();
		const { work, statements } = traceQueries(sqlite, handle);
		const rootId = testId("manifest");
		const { start } = objectFixture(handle, { now: () => 100 });
		const { rootGeneration } = start(rootId, "block", 256);
		const ids = Array.from({ length: 256 }, (_, i) => testId(`child-${i}`)).sort();
		work.run(({ objects }) => {
			const rows = ids.map(blobId => ({
				blobId, sizeBytes: 64, kind: "block" as const, storageGeneration: testId(`generation-${blobId}`),
				ownerEntryId: testId("entry"), pageMembers: null,
			}));
			expect(objects.insertChildren(rows, rootGeneration, 100)).toBe(true);
			objects.addEdges(ids.map(childId => ({ parentId: rootId, childId, declarationBatch: 0, createdHere: true })));
		});
		expect(statements.length).toBeLessThanOrEqual(37);
		expect(Math.max(...statements.map(s => s.params.length))).toBeLessThanOrEqual(100);
		expect(work.stores.objects.batch(rootId, 0).map(row => row.blobId)).toEqual(ids);
	});

	it("looks up reused children by ID even with a backlog of pending deletions", async () => {
		const { sqlite, handle } = await createSqliteCoordinator();
		const { work, statements, queryPlan } = traceQueries(sqlite, handle);
		const ids = Array.from({ length: 256 }, (_, i) => testId(`reuse-${i}`));
		work.run(({ objects }) => {
			objects.readMany(ids);
			objects.revive(ids);
		});
		expect(statements).toHaveLength(6);
		expect(Math.max(...statements.map(s => s.params.length))).toBeLessThanOrEqual(100);
		expect(queryPlan()).not.toMatch(/SCAN blobs|idx_blobs_state_delete_after/);
	});

	it("seeks active uploads and late declaration batches without scanning the vault", async () => {
		const { sqlite, handle } = await createSqliteCoordinator();
		const { work, queryPlan } = traceQueries(sqlite, handle);
		const { uploads, objects, leases } = work.stores;
		const rootId = testId("manifest");
		const pageId = testId("last-page");
		const mutationId = testId("mutation");
		const localVaultId = testId("device");
		work.stores.receipts.read(localVaultId, mutationId, 100);
		uploads.writers({
			rootId, localVaultId, mutationId, userId: "user", entryId: testId("entry"), transferId: testId("upload"),
			requestHash: Buffer.alloc(32), baseRevision: 0, memberKind: "page", expectedMembers: 1024, expiresAt: 1000,
		});
		leases.referencesRevision({ entryId: testId("entry"), rootId, revision: 5 }, 100);
		objects.lastMember(rootId);
		uploads.previousPage(rootId, pageId);
		objects.batch(pageId, 3);
		objects.hasMember(pageId, testId("block"));
		const details = queryPlan();
		expect(details).toContain("idx_active_upload_mutation");
		expect(details).toContain("idx_entry_versions_revision");
		expect(details).toContain("idx_one_writer");
		expect(details).toContain("idx_members_child");
		expect(details).toMatch(/SEARCH object_members USING PRIMARY KEY \(parent_id=\? AND declaration_batch=\?/);
		expect(details).not.toMatch(/SCAN (blobs|object_members|transfers|mutation_receipts)\b|USE TEMP B-TREE/);
	});

	it("binds storage keys in the transaction and rolls back a failed key lookup", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		const ids = [testId("a"), testId("b")].sort();
		for (const id of ids) stageBlobForTest(unitOfWork, id, 10, 100, 200);

		const { blobs, state } = unitOfWork.stores;
		expect(() => unitOfWork.run(stores => claimForDeletion(stores, ids, id => {
			if (id === ids[1]) throw new Error("cannot resolve storage key");
			return `old/${id}`;
		}, 200))).toThrow("cannot resolve storage key");
		for (const id of ids) expect(blobs.readBlob(id)).toMatchObject({ state: "staged", deleteAfter: 200 });
		expect(state.readStorageUsedBytes()).toBe(20);

		let prefix = "vault/";
		const claims = unitOfWork.run(stores => claimForDeletion(stores, ids, id => prefix + id, 200));
		prefix = "other/";
		expect(claims.map(c => c.storageKey)).toEqual(ids.map(id => `vault/${id}`));
		const confirmed = claims.filter(c => c.storageKey === `vault/${ids[0]}`);
		unitOfWork.run(stores => settleDeletion(stores, confirmed));
		expect(blobs.readBlob(ids[0])).toBeNull();
		expect(blobs.readBlob(ids[1])?.state).toBe("deleting");
		expect(state.readStorageUsedBytes()).toBe(10);
	});

	it("restores deleted records if accounting fails, and accounts once on retry", async () => {
		const { unitOfWork, handle } = await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, testId("blob"), 10, 100, 200);
		handle.exec(`CREATE TRIGGER fail_accounting BEFORE UPDATE OF storage_used_bytes ON coordinator_state
   BEGIN SELECT RAISE(ABORT, 'storage accounting write failed'); END`);
		const claims = unitOfWork.run(stores => claimForDeletion(stores, [testId("blob")], id => `vault/${id}`, 200));
		const settle = () => unitOfWork.run(stores => settleDeletion(stores, claims));
		expect(settle).toThrow("storage accounting write failed");
		expect(unitOfWork.stores.blobs.readBlob(testId("blob"))?.state).toBe("deleting");
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(10);
		handle.exec("DROP TRIGGER fail_accounting");
		expect(settle()).toHaveLength(1);
		expect(settle()).toHaveLength(0);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(0);
	});

	it("ignores a repeated GC confirmation after the ID has been staged again", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, testId("blob"), 10, 100, 200);
		const claims = unitOfWork.run(stores => claimForDeletion(stores, [testId("blob")], id => `vault/${id}`, 200));
		const confirm = () => unitOfWork.run(stores => settleDeletion(stores, claims));
		expect(confirm()).toEqual([{ blobId: testId("blob"), sizeBytes: 10 }]);

		stageBlobForTest(unitOfWork, testId("blob"), 25, 300, 400);
		expect(confirm()).toEqual([]);
		expect(unitOfWork.stores.blobs.readBlob(testId("blob"))).toMatchObject({ state: "staged", sizeBytes: 25 });
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(25);
	});

	it("ignores an occupied history bucket but rejects a version ID collision in another bucket", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		unitOfWork.run((stores) => {
			expect(stores.versions.insertEntryVersion(version)).toBe(true);
			expect(
				stores.versions.insertEntryVersion({
					...version,
					versionId: testId("second"),
					encryptedMetadata: "later",
				}),
			).toBe(false);
			expect(() => stores.versions.insertEntryVersion({ ...version, bucketStartMs: 1000 }))
				.toThrow(/UNIQUE constraint failed/);
		});
		expect(
			unitOfWork.stores.versions.listEntryVersions(testId("entry"), null, 0, 10),
		).toMatchObject([
			{ versionId: testId("version"), encryptedMetadata: "ciphertext" },
		]);
	});

	it("rejects promise-returning callbacks before committing writes", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		expect(() =>
			unitOfWork.run(() => {
				unitOfWork.stores.state.adjustStorageUsedBytes(10);
				// oxlint-disable-next-line unicorn/no-thenable -- Exercise thenable detection without scheduling work.
				return { then() {} } as unknown as void;
			}),
		).toThrow(TypeError);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(0);
	});
});
