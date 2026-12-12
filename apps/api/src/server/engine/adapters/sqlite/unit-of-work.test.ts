import { afterEach, describe, expect, it } from "vitest";
import type { EntryVersionRecord, CommittedEntry } from "../../domain/replication/revision";
import { claimForDeletion, settleDeletion } from "../../application/blobs/accounting";
import { stageBlobForTest } from "../../../../../test/helpers/coordinator";
import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
	testSession,
} from "../../../../../test/helpers/sqlite-coordinator";

afterEach(closeAllTestSqliteCoordinators);
const entry: CommittedEntry = {
	entryId: "entry",
	revision: 1,
	blobId: "blob",
	encryptedMetadata: "ciphertext",
	deleted: false,
	updatedSeq: 1,
	updatedAt: 100,
	updatedByUserId: "user",
	updatedByLocalVaultId: "local",
	lastMutationId: "m1",
};
const version: EntryVersionRecord = {
	versionId: "version",
	entryId: "entry",
	sourceRevision: 1,
	opType: "upsert",
	blobId: "blob",
	encryptedMetadata: "ciphertext",
	reason: "auto",
	bucketStartMs: 0,
	createdAt: 100,
	expiresAt: 1000,
	createdByUserId: "user",
	createdByLocalVaultId: "local",
};

describe("coordinator unit of work", () => {
	it("shares writes with reads across stores and rolls every table back on failure", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		const failure = new Error("injected failure");
		expect(() =>
			unitOfWork.run((stores) => {
				stores.blobs.persistStage("blob", {
					sizeBytes: 10,
					now: 100,
					deleteAfter: 200,
				});
				stores.state.adjustStorageUsedBytes(10);
				stores.entries.upsertEntry(entry);
				stores.versions.insertEntryVersion(version);
				stores.state.saveCommit(1, 100);
				stores.connections.recordLocalVaultConnection("user", "local", 100);
				expect(stores.entries.listEntryStates(0, 1, null, 10)).toHaveLength(1);
				expect(
					stores.versions.listEntryVersions("entry", null, 0, 10),
				).toHaveLength(1);
				expect(stores.blobReferences.read("blob", 100)).toEqual({
					hasCurrentReference: true,
					hasRetainedHistory: true,
				});
				throw failure;
			}),
		).toThrow(failure);
		expect(unitOfWork.stores.blobs.readBlob("blob")).toBeNull();
		expect(unitOfWork.stores.entries.readEntry("entry")).toBeNull();
		expect(
			unitOfWork.stores.versions.listEntryVersions("entry", null, 0, 10),
		).toEqual([]);
		expect(unitOfWork.stores.state.currentCursor()).toBe(0);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(0);
	});

	it("counts repeated staging once and preserves the original staging age", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, "blob", 10, 100, 200);
		stageBlobForTest(unitOfWork, "blob", 10, 150, 250);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(10);
		expect(unitOfWork.stores.blobs.readBlob("blob")).toMatchObject({
			createdAt: 100,
			lastUploadedAt: 150,
			deleteAfter: 250,
		});
	});

	it("rolls back a mutation batch when persistence fails after an accepted sibling", async () => {
		const { unitOfWork, handle, commitEntries } =
			await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, "blob", 10, Date.now(), Date.now() + 1000);
		handle.exec(`CREATE TRIGGER fail_second_entry BEFORE INSERT ON entries
   WHEN NEW.entry_id = 'entry-2' BEGIN SELECT RAISE(ABORT, 'second entry write failed'); END`);
		await expect(
			commitEntries(testSession(), {
				mutations: ["entry-1", "entry-2"].map((entryId) => ({
					entryId,
					mutationId: entryId,
					op: "upsert" as const,
					baseRevision: 0,
					blobId: "blob",
					encryptedMetadata: "ciphertext",
				})),
			}),
		).rejects.toThrow("second entry write failed");
		expect(unitOfWork.stores.state.currentCursor()).toBe(0);
		expect(unitOfWork.stores.entries.readEntry("entry-1")).toBeNull();
		expect(
			unitOfWork.stores.versions.listEntryVersions("entry-1", null, 0, 10),
		).toEqual([]);
		expect(unitOfWork.stores.blobs.readBlob("blob")?.state).toBe("staged");
	});

	it("restores deleted records if accounting fails, and accounts once on retry", async () => {
		const { unitOfWork, handle } = await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, "blob", 10, 100, 200);
		handle.exec(`CREATE TRIGGER fail_accounting BEFORE UPDATE OF storage_used_bytes ON coordinator_state
   BEGIN SELECT RAISE(ABORT, 'storage accounting write failed'); END`);
		const claims = unitOfWork.run(stores => claimForDeletion(stores, ["blob"], 200));
		const settle = () => unitOfWork.run(stores => settleDeletion(stores, claims));
		expect(settle).toThrow("storage accounting write failed");
		expect(unitOfWork.stores.blobs.readBlob("blob")?.state).toBe("deleting");
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(10);
		handle.exec("DROP TRIGGER fail_accounting");
		expect(settle()).toHaveLength(1);
		expect(settle()).toHaveLength(0);
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(0);
	});

	it("ignores a repeated GC confirmation after the ID has been staged again", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		stageBlobForTest(unitOfWork, "blob", 10, 100, 200);
		const claims = unitOfWork.run(stores => claimForDeletion(stores, ["blob"], 200));
		const confirm = () => unitOfWork.run(stores => settleDeletion(stores, claims));
		expect(confirm()).toEqual([{ blobId: "blob", sizeBytes: 10 }]);

		stageBlobForTest(unitOfWork, "blob", 25, 300, 400);
		expect(confirm()).toEqual([]);
		expect(unitOfWork.stores.blobs.readBlob("blob")).toMatchObject({ state: "staged", sizeBytes: 25 });
		expect(unitOfWork.stores.state.readStorageUsedBytes()).toBe(25);
	});

	it("reports version conflicts without overwriting the first snapshot in a bucket", async () => {
		const { unitOfWork } = await createSqliteCoordinator();
		unitOfWork.run((stores) => {
			expect(stores.versions.insertEntryVersion(version)).toBe(true);
			expect(
				stores.versions.insertEntryVersion({
					...version,
					versionId: "second",
					encryptedMetadata: "later",
				}),
			).toBe(false);
			expect(
				stores.versions.insertEntryVersion({ ...version, bucketStartMs: 1000 }),
			).toBe(false);
		});
		expect(
			unitOfWork.stores.versions.listEntryVersions("entry", null, 0, 10),
		).toMatchObject([
			{ versionId: "version", encryptedMetadata: "ciphertext" },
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
