import { afterEach, describe, expect, it } from "vitest";

import { SyncCoordinatorApplicationError } from "../../application/errors";
import type { CoordinatorUnitOfWork } from "../../application/ports/unit-of-work";
import { GC_BATCH_SIZE } from "../../application/blobs/gc";
import {
	deleteCollectibleBlobRecords,
	deleteUnreferencedStagedBlob as deleteStaged,
} from "../../application/blobs/accounting";
import { markUnpinnedBlobPendingDelete } from "../../application/blobs/references";
import { earliestGcDeadline } from "../../domain/blobs/gc-policy";
import { stageBlobForTest } from "../../../../../test/helpers/coordinator";
import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
	testSession,
} from "../../../../../test/helpers/sqlite-coordinator";

afterEach(() => {
	closeAllTestSqliteCoordinators();
});

describe("sqlite backend: blob staging", () => {
	it("stages a blob and increments storage used bytes", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator();

		await stage(unitOfWork, "blob-1", 1_000, 100, 200);

		expect(blobStore.readBlob("blob-1")).toMatchObject({
			blobId: "blob-1",
			state: "staged",
			sizeBytes: 1_000,
		});
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(1_000);
	});

	it("retries an unreferenced stale stage without pausing or changing its creation time", async () => {
		const { unitOfWork, blobStore, cursorStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-stale", 1_000, 100, 200);

		const retriedAt = 100 + 60 * 60 * 1000;
		await expect(
			stage(unitOfWork, "blob-stale", 1_000, retriedAt, retriedAt + 100),
		).resolves.toEqual({
			status: "staged",
		});
		expect(cursorStore.readSyncPause()).toBeNull();
		expect(blobStore.readBlob("blob-stale")).toMatchObject({
			createdAt: 100,
			lastUploadedAt: retriedAt,
			deleteAfter: retriedAt + 100,
		});
	});

	it("rejects a blob larger than the configured max file size", async () => {
		const { unitOfWork } = await createSqliteCoordinator("vault-1", {
			storageLimitBytes: 1_000_000_000,
			maxFileSizeBytes: 10,
			versionHistoryRetentionDays: 1,
		});

		await expect(stage(unitOfWork, "blob-1", 11, 100, 200)).rejects.toThrow(
			SyncCoordinatorApplicationError,
		);
	});

	it("rejects a blob that would exceed the vault storage quota", async () => {
		const { unitOfWork } = await createSqliteCoordinator("vault-1", {
			storageLimitBytes: 1_000,
			maxFileSizeBytes: 10_000_000,
			versionHistoryRetentionDays: 1,
		});

		await expect(stage(unitOfWork, "blob-1", 2_000, 100, 200)).rejects.toThrow(
			SyncCoordinatorApplicationError,
		);
	});

	it("does not mutate storage_used_bytes when a stage is rejected mid-transaction", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator("vault-1", {
				storageLimitBytes: 1_000,
				maxFileSizeBytes: 10_000_000,
				versionHistoryRetentionDays: 1,
			});

		await stage(unitOfWork, "blob-a", 500, 100, 200);
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(500);

		await expect(stage(unitOfWork, "blob-b", 900, 100, 200)).rejects.toThrow(
			SyncCoordinatorApplicationError,
		);

		// The rejected stage must not have partially applied: no leftover blob
		// row, and the quota counter must reflect only the first, successful
		// stage. This is the transactional invariant the DO model gets for
		// free from `this.getDb().transaction(...)`; better-sqlite3's sync
		// transaction must roll back the same way on a thrown error.
		expect(blobStore.readBlob("blob-b")).toBeNull();
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(500);
	});

	it("rejects re-staging a blob that is already live", async () => {
		const { unitOfWork, blobStore, commitEntries } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-1", 100, 1_000, 2_000);
		await commitEntries(testSession(), {
			mutations: [
				{
					mutationId: "m1",
					entryId: "entry-1",
					op: "upsert",
					baseRevision: 0,
					blobId: "blob-1",
					encryptedMetadata: "ciphertext",
				},
			],
		});

		expect(blobStore.readBlob("blob-1")?.state).toBe("live");
		await expect(
			stage(unitOfWork, "blob-1", 100, 3_000, 4_000),
		).rejects.toThrow(SyncCoordinatorApplicationError);
	});

	it("collects a staged-but-never-committed blob once its grace period passes", async () => {
		const { unitOfWork, blobStore, blobGcStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-1", 100, 1_000, 1_500);

		unitOfWork.stores.versions.expireEntryVersions(2_000);
		const ready = blobGcStore.listCollectibleBlobs(2_000, 10);
		expect(ready.map((row) => row.blobId)).toContain("blob-1");

		deleteCollectible(unitOfWork, ["blob-1"], 2_000);
		expect(blobStore.readBlob("blob-1")).toBeNull();
	});

	it("deletes a collectible batch in one statement and skips referenced blobs", async () => {
		const { unitOfWork, blobStore, handle, healthStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-a", 100, 1_000, 1_500);
		await stage(unitOfWork, "blob-b", 50, 1_000, 1_500);
		await stage(unitOfWork, "blob-referenced", 25, 1_000, 1_500);
		handle.exec(
			`
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			"entry-referenced",
			1,
			"blob-referenced",
			"metadata",
			0,
			1,
			1_000,
			"user-1",
			"local-1",
			"mutation-1",
		);

		expect(
			deleteCollectible(
				unitOfWork,
				["blob-a", "blob-b", "blob-referenced"],
				2_000,
			)
				.map((blob) => blob.blobId)
				.sort(),
		).toEqual(["blob-a", "blob-b"]);
		expect(blobStore.readBlob("blob-a")).toBeNull();
		expect(blobStore.readBlob("blob-b")).toBeNull();
		expect(blobStore.readBlob("blob-referenced")?.state).toBe("staged");
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(25);
	});

	it("deletes more collectible blobs than the durable object parameter limit allows", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator();
		const blobIds = Array.from({ length: 101 }, (_, index) => `blob-${index}`);
		for (const blobId of blobIds) {
			await stage(unitOfWork, blobId, 1, 1_000, 1_500);
		}

		expect(
			deleteCollectible(unitOfWork, blobIds, 2_000)
				.map((blob) => blob.blobId)
				.sort(),
		).toEqual([...blobIds].sort());
		expect(blobIds.every((blobId) => blobStore.readBlob(blobId) === null)).toBe(
			true,
		);
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(0);
	});

	it("deletes an unreferenced staged blob and reports a missing row", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-1", 100, 1_000, 2_000);

		expect(deleteUnreferencedStagedBlob(unitOfWork, "blob-1", 1_500)).toBe(
			"deleted",
		);
		expect(blobStore.readBlob("blob-1")).toBeNull();
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(0);
		expect(deleteUnreferencedStagedBlob(unitOfWork, "blob-1", 1_500)).toBe(
			"missing",
		);
	});

	it("does not delete a staged blob that is still referenced", async () => {
		const { unitOfWork, blobStore, handle, healthStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-1", 100, 1_000, 2_000);
		handle.exec(
			`
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			"entry-1",
			1,
			"blob-1",
			"metadata",
			0,
			1,
			1_000,
			"user-1",
			"local-1",
			"mutation-1",
		);

		expect(deleteUnreferencedStagedBlob(unitOfWork, "blob-1", 1_500)).toBe(
			"referenced",
		);
		expect(blobStore.readBlob("blob-1")).toMatchObject({
			blobId: "blob-1",
			state: "staged",
		});
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(100);
	});

	it("marks a live blob pending-delete once its entry stops referencing it", async () => {
		const { unitOfWork, blobStore, commitEntries } =
			await createSqliteCoordinator();
		await stage(unitOfWork, "blob-1", 100, 1_000, 2_000);
		await commitEntries(testSession(), {
			mutations: [
				{
					mutationId: "m-live",
					entryId: "entry-1",
					op: "upsert",
					baseRevision: 0,
					blobId: "blob-1",
					encryptedMetadata: "ciphertext",
				},
			],
		});
		expect(blobStore.readBlob("blob-1")?.state).toBe("live");

		await commitEntries(testSession(), {
			mutations: [
				{
					mutationId: "m-delete",
					entryId: "entry-1",
					op: "delete",
					baseRevision: 1,
					blobId: null,
					encryptedMetadata: "",
				},
			],
		});

		expect(blobStore.readBlob("blob-1")?.state).toBe("pending_delete");
	});

	it("retires a shared blob only after its last current reference and reuses it without charging twice", async () => {
		const { unitOfWork, blobStore, commitEntries, cursorStore, blobGcStore } = await createSqliteCoordinator();
		await stage(unitOfWork, "shared", 100, 1_000, 2_000);
		const change = (entryId: string, baseRevision: number, op: "upsert" | "delete") => ({
			entryId, baseRevision, op, mutationId: entryId + "-" + baseRevision,
			blobId: op === "upsert" ? "shared" : null, encryptedMetadata: "ciphertext",
		});
		const session = testSession();
		await commitEntries(session, { mutations: [
			change("a", 0, "upsert"), change("b", 0, "upsert"), change("a", 1, "delete"),
		] });
		expect(blobStore.readBlob("shared")?.state).toBe("live");

		await commitEntries(session, { mutations: [change("b", 1, "delete")] });
		expect(blobStore.readBlob("shared")?.state).toBe("pending_delete");
		expect(blobGcStore.listCollectibleBlobs(Date.now(), 1, ["shared"])).toEqual([]);

		const result = await commitEntries(session, { mutations: [change("a", 2, "upsert")] });
		expect(result.broadcastCursor).toBe(5);
		expect(blobStore.readBlob("shared")).toMatchObject({ state: "live", deleteAfter: null });
		expect(cursorStore.readStorageUsedBytes()).toBe(100);
	});

	it("marks an unreferenced live blob pending-delete through the GC store", async () => {
		const { unitOfWork, blobStore, handle } = await createSqliteCoordinator();
		await stage(unitOfWork, "blob-1", 100, 1_000, 2_000);
		handle.exec(
			"UPDATE blobs SET state = ?, delete_after = NULL WHERE blob_id = ?",
			"live",
			"blob-1",
		);

		markBlobPendingDeleteIfUnpinned(unitOfWork, "blob-1", 3_000);

		expect(blobStore.readBlob("blob-1")).toMatchObject({
			state: "pending_delete",
			deleteAfter: 3_000,
		});
	});

	it("keeps a blob collectible only after retained history expires", async () => {
		const { unitOfWork, blobGcStore, handle } = await createSqliteCoordinator();
		await stage(unitOfWork, "blob-history", 100, 1_000, 1_500);
		handle.exec(
			"UPDATE blobs SET state = ?, delete_after = ? WHERE blob_id = ?",
			"pending_delete",
			1_500,
			"blob-history",
		);
		handle.exec(
			`
			INSERT INTO entry_versions (
				version_id, entry_id, source_revision, op_type, blob_id,
				encrypted_metadata, reason, bucket_start_ms, captured_at,
				expires_at, created_by_user_id, created_by_local_vault_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			"version-1",
			"entry-1",
			1,
			"upsert",
			"blob-history",
			"metadata",
			"auto",
			null,
			1_000,
			3_000,
			"user-1",
			"local-1",
		);

		unitOfWork.stores.versions.expireEntryVersions(2_000);
		expect(blobGcStore.listCollectibleBlobs(2_000, 1, ["blob-history"])).toEqual([]);

		unitOfWork.stores.versions.expireEntryVersions(3_000);
		expect(
			blobGcStore.listCollectibleBlobs(3_000, 1, ["blob-history"])[0],
		).toMatchObject({
			blobId: "blob-history",
		});
	});

	it("returns the earliest future GC deadline", async () => {
		const { unitOfWork, blobGcStore } = await createSqliteCoordinator();
		await stage(unitOfWork, "blob-deadline", 100, 1_000, 5_000);

		expect(earliestGcDeadline(blobGcStore.readGcDeadlines(2_000), 2_000)).toBe(
			5_000,
		);
		expect(earliestGcDeadline(blobGcStore.readGcDeadlines(5_000), 5_000)).toBe(
			5_000,
		);
		deleteCollectible(unitOfWork, ["blob-deadline"], 5_000);
		expect(
			earliestGcDeadline(blobGcStore.readGcDeadlines(5_000), 5_000),
		).toBeNull();
	});

	it("keeps due GC work scheduled after the first deletion batch", async () => {
		const { unitOfWork, blobGcStore } = await createSqliteCoordinator();
		for (let i = 0; i < GC_BATCH_SIZE + 1; i += 1) {
			await stage(unitOfWork, `blob-${i}`, 1, 1_000, 1_500);
		}

		const firstBatch = blobGcStore.listCollectibleBlobs(2_000, GC_BATCH_SIZE);
		expect(firstBatch).toHaveLength(GC_BATCH_SIZE);
		expect(
			deleteCollectible(
				unitOfWork,
				firstBatch.map((blob) => blob.blobId),
				2_000,
			),
		).toHaveLength(GC_BATCH_SIZE);

		expect(earliestGcDeadline(blobGcStore.readGcDeadlines(2_000), 2_000)).toBe(
			2_000,
		);
	});

	it("does not keep scheduling a due staged blob that is referenced", async () => {
		const { unitOfWork, blobGcStore, handle } = await createSqliteCoordinator();
		await stage(unitOfWork, "blob-referenced-due", 100, 1_000, 1_500);
		handle.exec(
			`
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			"entry-referenced-due",
			1,
			"blob-referenced-due",
			"metadata",
			0,
			1,
			1_000,
			"user-1",
			"local-1",
			"mutation-1",
		);

		expect(
			earliestGcDeadline(blobGcStore.readGcDeadlines(2_000), 2_000),
		).toBeNull();
	});
});

async function stage(
	unitOfWork: CoordinatorUnitOfWork,
	blobId: string,
	sizeBytes: number,
	now: number,
	deleteAfter: number,
) {
	return stageBlobForTest(unitOfWork, blobId, sizeBytes, now, deleteAfter);
}
function deleteUnreferencedStagedBlob(
	unitOfWork: CoordinatorUnitOfWork,
	blobId: string,
	now: number,
) {
	return unitOfWork.run((stores) => deleteStaged(stores, blobId, now));
}
function markBlobPendingDeleteIfUnpinned(
	unitOfWork: CoordinatorUnitOfWork,
	blobId: string,
	now: number,
) {
	return unitOfWork.run((stores) =>
		markUnpinnedBlobPendingDelete(stores, blobId, now),
	);
}
function deleteCollectible(
	unitOfWork: CoordinatorUnitOfWork,
	ids: readonly string[],
	now: number,
) {
	return unitOfWork.run((stores) =>
		deleteCollectibleBlobRecords(stores, ids, now),
	);
}
