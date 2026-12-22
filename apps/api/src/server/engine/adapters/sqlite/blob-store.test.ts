import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { encodeId } from "../../../db/do/uuid";
import { testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it } from "vitest";

import { SyncCoordinatorApplicationError } from "../../application/errors";
import type { CoordinatorUnitOfWork } from "../../application/ports/unit-of-work";
import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";
import { claimForDeletion, eligibleClaims, settleDeletion } from "../../application/blobs/accounting";
import { canReadBlob } from "../../application/blobs/references";
import { enqueueBlobDeletion } from "../../application/blobs/lifecycle";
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

		await stage(unitOfWork, testId("blob-1"), 1_000, 100, 200);

		expect(blobStore.readBlob(testId("blob-1"))).toMatchObject({
			blobId: testId("blob-1"),
			state: "staged",
			sizeBytes: 1_000,
		});
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(1_000);
	});

	it("retries an unreferenced stale stage without pausing or changing its creation time", async () => {
		const { unitOfWork, blobStore, cursorStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-stale"), 1_000, 100, 200);

		const retriedAt = 100 + 60 * 60 * 1000;
		await expect(
			stage(unitOfWork, testId("blob-stale"), 1_000, retriedAt, retriedAt + 100),
		).resolves.toEqual({
			status: "staged",
		});
		expect(cursorStore.readSyncPause()).toBeNull();
		expect(blobStore.readBlob(testId("blob-stale"))).toMatchObject({
			createdAt: 100,
			lastUploadedAt: retriedAt,
			deleteAfter: retriedAt + 100,
		});
	});

	it("allows one blob to use the full vault quota", async () => {
		const { unitOfWork } = await createSqliteCoordinator(testId("vault-1"), {
			storageLimitBytes: 1_000_000_000,
			versionHistoryRetentionDays: 1,
		});

		await expect(stage(unitOfWork, testId("blob-1"), 1_000_000_000, 100, 200)).resolves.toEqual({ status: "staged" });
	});

	it("rejects a blob that would exceed the vault storage quota", async () => {
		const { unitOfWork } = await createSqliteCoordinator(testId("vault-1"), {
			storageLimitBytes: 1_000,
			versionHistoryRetentionDays: 1,
		});

		await expect(stage(unitOfWork, testId("blob-1"), 2_000, 100, 200)).rejects.toThrow(
			SyncCoordinatorApplicationError,
		);
	});

	it("does not mutate storage_used_bytes when a stage is rejected mid-transaction", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator(testId("vault-1"), {
				storageLimitBytes: 1_000,
				versionHistoryRetentionDays: 1,
			});

		await stage(unitOfWork, testId("blob-a"), 500, 100, 200);
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(500);

		await expect(stage(unitOfWork, testId("blob-b"), 900, 100, 200)).rejects.toThrow(
			SyncCoordinatorApplicationError,
		);

		// The rejected stage must not have partially applied: no leftover blob
		// row, and the quota counter must reflect only the first, successful
		// stage. This is the transactional invariant the DO model gets for
		// free from `this.getDb().transaction(...)`; bun:sqlite's sync
		// transaction must roll back the same way on a thrown error.
		expect(blobStore.readBlob(testId("blob-b"))).toBeNull();
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(500);
	});

	it("rejects re-staging a blob that is already live", async () => {
		const { unitOfWork, blobStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-1"), 100, 1_000, 2_000);
		unitOfWork.run(({ blobs }) => {
			blobs.updateState(testId("blob-1"), "live", null);
		});

		expect(blobStore.readBlob(testId("blob-1"))?.state).toBe("live");
		await expect(
			stage(unitOfWork, testId("blob-1"), 100, 3_000, 4_000),
		).rejects.toThrow(SyncCoordinatorApplicationError);
	});

	it("collects a staged-but-never-committed blob once its grace period passes", async () => {
		const { unitOfWork, blobStore, blobGcStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-1"), 100, 1_000, 1_500);

		unitOfWork.stores.versions.expireEntryVersions(2_000);
		const ready = eligibleClaims(blobGcStore, [testId("blob-1")], 2_000);
		expect(ready).toContain(testId("blob-1"));

		deleteCollectible(unitOfWork, [testId("blob-1")], 2_000);
		expect(blobStore.readBlob(testId("blob-1"))).toBeNull();
	});

	it("claims a collectible batch and skips referenced blobs", async () => {
		const { unitOfWork, blobStore, handle, healthStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-a"), 100, 1_000, 1_500);
		await stage(unitOfWork, testId("blob-b"), 50, 1_000, 1_500);
		await stage(unitOfWork, testId("blob-referenced"), 25, 1_000, 1_500);
		handle.exec(
			`
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			encodeId(testId("entry-referenced")),
			1,
			encodeId(testId("blob-referenced")),
			"metadata",
			0,
			1,
			1_000,
			"user-1",
			encodeId(testId("local-1")),
			encodeId(testId("mutation-1")),
		);

		expect(
			deleteCollectible(
				unitOfWork,
				[testId("blob-a"), testId("blob-b"), testId("blob-referenced")],
				2_000,
			)
				.map((blob) => blob.blobId)
				.sort(),
		).toEqual([testId("blob-a"), testId("blob-b")]);
		expect(blobStore.readBlob(testId("blob-a"))).toBeNull();
		expect(blobStore.readBlob(testId("blob-b"))).toBeNull();
		expect(blobStore.readBlob(testId("blob-referenced"))?.state).toBe("staged");
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(25);
	});

	it("deletes more collectible blobs than the durable object parameter limit allows", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator();
		const blobIds = Array.from({ length: 101 }, (_, index) => testId(`blob-${index}`));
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

	it("releases an unreferenced stage only once and removes its row", async () => {
		const { unitOfWork, blobStore, healthStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-1"), 100, 1_000, 2_000);

		expect(deleteCollectible(unitOfWork, [testId("blob-1")], 2_000)).toHaveLength(1);
		expect(blobStore.readBlob(testId("blob-1"))).toBeNull();
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(0);
		expect(deleteCollectible(unitOfWork, [testId("blob-1")], 2_000)).toHaveLength(0);
	});

	it("does not delete a staged blob that is still referenced", async () => {
		const { unitOfWork, blobStore, handle, healthStore } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-1"), 100, 1_000, 2_000);
		handle.exec(
			`
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			encodeId(testId("entry-1")),
			1,
			encodeId(testId("blob-1")),
			"metadata",
			0,
			1,
			1_000,
			"user-1",
			encodeId(testId("local-1")),
			encodeId(testId("mutation-1")),
		);

		expect(deleteCollectible(unitOfWork, [testId("blob-1")], 2_000)).toHaveLength(0);
		expect(blobStore.readBlob(testId("blob-1"))).toMatchObject({
			blobId: testId("blob-1"),
			state: "staged",
		});
		expect(healthStore.readStorageStatus().storageUsedBytes).toBe(100);
	});

	it("marks a live blob pending-delete once its entry stops referencing it", async () => {
		const { unitOfWork, blobStore, entryStore, commitV3 } =
			await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-1"), 100, 1_000, 2_000);
		unitOfWork.run(({ blobs, entries, state }) => {
			blobs.updateState(testId("blob-1"), "live", null);
			entries.upsertEntry({
				entryId: testId("entry-1"), revision: 1, blobId: testId("blob-1"),
				encryptedMetadata: "ciphertext", deleted: false, updatedSeq: 1, updatedAt: 1_000,
				updatedByUserId: "user-1", updatedByLocalVaultId: testId("local-vault-1"),
				lastMutationId: testId("m-live"),
			});
			state.saveCommit(1, 1_000);
		});
		expect(entryStore.readEntry(testId("entry-1"))?.blobId).toBe(testId("blob-1"));
		expect(blobStore.readBlob(testId("blob-1"))?.state).toBe("live");

		await commitV3(testSession(), {
			mutations: [
				{
					mutationId: testId("m-delete"),
					entryId: testId("entry-1"),
					op: "delete",
					baseRevision: 1,
					contentRef: null,
					encryptedMetadata: envelope("deleted"),
				},
			],
		});

		expect(blobStore.readBlob(testId("blob-1"))?.state).toBe("pending_delete");
	});

	it("retires a shared blob only after its last current reference and reuses it without charging twice", async () => {
		const { unitOfWork, blobStore, commitV3, cursorStore, blobGcStore, historyStore, healthStore } = await createSqliteCoordinator();
		const snapshot = () => healthStore.readHealthSnapshot(Date.now(), 0);
		await stage(unitOfWork, testId("shared"), 100, 1_000, 2_000);
		expect(snapshot()).toMatchObject({ entryCount: 0, liveBlobCount: 0, stagedBlobCount: 1 });
		unitOfWork.run(({ blobs, entries, state }) => {
			blobs.updateState(testId("shared"), "live", null);
			for (const [index, key] of (["a", "b"] as const).entries()) {
				entries.upsertEntry({
					entryId: testId(key), revision: 1, blobId: testId("shared"),
					encryptedMetadata: "ciphertext", deleted: false, updatedSeq: index + 1, updatedAt: 1_000,
					updatedByUserId: "user-1", updatedByLocalVaultId: testId("local-vault-1"),
					lastMutationId: testId(`${key}-0`),
				});
			}
			state.saveCommit(2, 1_000);
		});
		const session = testSession();
		await commitV3(session, {
			mutations: [{
				entryId: testId("a"), baseRevision: 1, op: "delete",
				mutationId: testId("a-1"), contentRef: null, encryptedMetadata: envelope("ciphertext"),
			}],
		});
		expect(blobStore.readBlob(testId("shared"))?.state).toBe("live");
		expect(snapshot()).toMatchObject({ entryCount: 1, liveBlobCount: 1 });

		await commitV3(session, {
			mutations: [{
				entryId: testId("b"), baseRevision: 1, op: "delete",
				mutationId: testId("b-1"), contentRef: null, encryptedMetadata: envelope("ciphertext"),
			}],
		});
		expect(blobStore.readBlob(testId("shared"))?.state).toBe("pending_delete");
		expect(snapshot()).toMatchObject({ entryCount: 0, liveBlobCount: 0 });
		expect(eligibleClaims(blobGcStore, [testId("shared")], Date.now())).toEqual([]);

		const [version] = historyStore.listEntryVersions(testId("a"), null, 0, 10);
		const result = await commitV3(session, {
			mutations: [{
				entryId: testId("a"), baseRevision: 2, op: "upsert",
				mutationId: testId("a-2"), versionId: version.versionId,
				contentRef: { rootKind: "whole", rootId: testId("shared") },
				encryptedMetadata: envelope("ciphertext"),
			}],
		});
		expect(result.broadcastCursor).toBe(5);
		expect(blobStore.readBlob(testId("shared"))).toMatchObject({ state: "live", deleteAfter: null });
		expect(cursorStore.readStorageUsedBytes()).toBe(100);
		expect(snapshot()).toMatchObject({ entryCount: 1, liveBlobCount: 1 });
	});

	it("keeps an unknown persisted state out of explicit deletion and GC", async () => {
		const { unitOfWork, blobStore, handle } = await createSqliteCoordinator();
		const id = testId("unknown");
		await stage(unitOfWork, id, 100, 1_000, 2_000);
		handle.exec("UPDATE blobs SET state = ? WHERE blob_id = ?", "unknown", encodeId(id));

		unitOfWork.run(stores => {
			enqueueBlobDeletion(stores, id, 3_000);
			expect(blobStore.readBlob(id)).toMatchObject({ state: "unknown", deleteAfter: 2_000 });
			expect(canReadBlob(stores, id, 3_000)).toBe(false);
			expect(claimForDeletion(stores, [id], id => `vault/${id}`, 3_000, 3_000)).toEqual([]);
			expect(stores.state.readStorageUsedBytes()).toBe(100);
		});
	});

	it("marks an unreferenced live blob pending-delete through the GC store", async () => {
		const { unitOfWork, blobStore, handle } = await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-1"), 100, 1_000, 2_000);
		handle.exec(
			"UPDATE blobs SET state = ?, delete_after = NULL WHERE blob_id = ?",
			"live",
			encodeId(testId("blob-1")),
		);

		unitOfWork.run(stores => enqueueBlobDeletion(stores, testId("blob-1"), 3_000));

		expect(blobStore.readBlob(testId("blob-1"))).toMatchObject({
			state: "pending_delete",
			deleteAfter: 3_000,
		});
	});

	it("keeps a blob collectible only after retained history expires", async () => {
		const { unitOfWork, blobGcStore, handle } = await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-history"), 100, 1_000, 1_500);
		handle.exec(
			"UPDATE blobs SET state = ?, delete_after = ? WHERE blob_id = ?",
			"pending_delete",
			1_500,
			encodeId(testId("blob-history")),
		);
		handle.exec(
			`
			INSERT INTO entry_versions (
				version_id, entry_id, source_revision, op_type, blob_id,
				encrypted_metadata, reason, bucket_start_ms, captured_at,
				expires_at, created_by_user_id, created_by_local_vault_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			encodeId(testId("version-1")),
			encodeId(testId("entry-1")),
			1,
			"upsert",
			encodeId(testId("blob-history")),
			"metadata",
			"auto",
			null,
			1_000,
			3_000,
			"user-1",
			encodeId(testId("local-1")),
		);

		unitOfWork.stores.versions.expireEntryVersions(2_000);
		expect(eligibleClaims(blobGcStore, [testId("blob-history")], 2_000)).toEqual([]);

		unitOfWork.stores.versions.expireEntryVersions(3_000);
		expect(
			eligibleClaims(blobGcStore, [testId("blob-history")], 3_000)[0],
		).toBe(testId("blob-history"));
	});

	it("returns the earliest future GC deadline", async () => {
		const { unitOfWork, blobGcStore } = await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-deadline"), 100, 1_000, 5_000);

		expect(blobGcStore.nextDeadline(2_000)).toBe(5_000);
		expect(blobGcStore.nextDeadline(5_000)).toBe(5_000);
		deleteCollectible(unitOfWork, [testId("blob-deadline")], 5_000);
		expect(blobGcStore.nextDeadline(5_000)).toBeNull();
	});

	it("keeps due GC work scheduled after the first deletion batch", async () => {
		const { unitOfWork, blobGcStore } = await createSqliteCoordinator();
		for (let i = 0; i < GC_BATCH_SIZE + 1; i += 1) {
			await stage(unitOfWork, testId(`blob-${i}`), 1, 1_000, 1_500);
		}

		const firstBatch = blobGcStore.dueBlobIds(2_000, GC_BATCH_SIZE, 2_000);
		expect(firstBatch).toHaveLength(GC_BATCH_SIZE);
		expect(
			deleteCollectible(
				unitOfWork,
				firstBatch,
				2_000,
			),
		).toHaveLength(GC_BATCH_SIZE);

		expect(blobGcStore.nextDeadline(2_000)).toBe(2_000);
	});

	it("moves a referenced stage out of the scheduling index after a bounded inspection", async () => {
		const { unitOfWork, blobGcStore, handle } = await createSqliteCoordinator();
		await stage(unitOfWork, testId("blob-referenced-due"), 100, 1_000, 1_500);
		handle.exec(
			`
			INSERT INTO entries (
				entry_id, revision, blob_id, encrypted_metadata, deleted,
				updated_seq, updated_at, updated_by_user_id,
				updated_by_local_vault_id, last_mutation_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`,
			encodeId(testId("entry-referenced-due")),
			1,
			encodeId(testId("blob-referenced-due")),
			"metadata",
			0,
			1,
			1_000,
			"user-1",
			encodeId(testId("local-1")),
			encodeId(testId("mutation-1")),
		);

		blobGcStore.deferProtected([testId("blob-referenced-due")], 2_000);
		expect(blobGcStore.nextDeadline(2_000)).toBeNull();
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

function deleteCollectible(
	unitOfWork: CoordinatorUnitOfWork,
	ids: readonly string[],
	now: number,
) {
	const claims = unitOfWork.run(stores => claimForDeletion(stores, ids, id => `vault/${id}`, now));
	return unitOfWork.run(stores => settleDeletion(stores, claims));
}
