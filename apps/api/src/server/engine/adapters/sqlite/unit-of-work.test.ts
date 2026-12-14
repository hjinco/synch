import { testId } from "../../../../../test/helpers/uuid";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import * as schema from "../../../db/do";
import type { EntryVersionRecord, CommittedEntry } from "../../domain/replication/revision";
import { claimForDeletion, settleDeletion } from "../../application/blobs/accounting";
import { purgeEntryHistory } from "../../application/blobs/lifecycle";
import { SqliteCoordinatorUnitOfWork } from "./unit-of-work";
import { stageBlobForTest } from "../../../../../test/helpers/coordinator";
import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
	testSession,
} from "../../../../../test/helpers/sqlite-coordinator";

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
		const plan = statements.flatMap(({ query, params }) =>
			handle.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray());
		const details = plan.map(row => row.detail).join("\n");
		expect(details).toMatch(/SEARCH blobs USING .*\(blob_id=\?\)/);
		expect(details).toContain("idx_entries_blob_id");
		expect(details).toContain("idx_entry_versions_blob_expires_at");
		expect(details).not.toMatch(/SCAN (entries|entry_versions|blobs)\b/);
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

	it("reports version conflicts without overwriting the first snapshot in a bucket", async () => {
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
			expect(
				stores.versions.insertEntryVersion({ ...version, bucketStartMs: 1000 }),
			).toBe(false);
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
