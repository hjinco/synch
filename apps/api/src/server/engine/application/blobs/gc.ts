import type { BlobOperationLocks } from "./operation-locks";
import { SyncCoordinatorApplicationError } from "../errors";
import type { ReportError } from "../ports/runtime";
import { markUnpinnedBlobPendingDelete } from "./references";
import { deleteCollectibleBlobRecords } from "./accounting";
import { decideBlobCollection, earliestGcDeadline, reclaimedBlobIds } from "../../domain/blobs/gc-policy";
import type { BlobGcCandidate } from "../ports/blob-gc-queries";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { BlobObjectKeyBuilder, BlobObjectRepository } from "../ports/blob-objects";
import type { MaintenanceScheduler } from "../ports/maintenance";
import type { StorageChangeNotifications } from "../ports/health-store";

/** Matches R2/S3 bulk-delete limits so one GC tick is one object-store round trip. */
export const GC_BATCH_SIZE = 1000;

export class BlobObjectBatchDeleteError extends Error {
	readonly name = "BlobObjectBatchDeleteError";

	constructor(
		readonly failedKeys: readonly string[],
		readonly deletedCount: number,
	) {
		super("blob_object_batch_delete_failed");
	}
}

export type RunBlobGcOptions = {
	now?: number;
	scheduleHealthFlush?: boolean;
	scheduleNextGc?: boolean;
};

type Dependencies = {
	blobLocks: BlobOperationLocks;
	now: () => number;
	reportError: ReportError;
	unitOfWork: CoordinatorUnitOfWork<"gc" | "blobs" | "blobReferences" | "versions" | "state">;
	blobStorage: BlobObjectRepository;
	objectKeyBuilder: BlobObjectKeyBuilder;
	maintenanceScheduler: MaintenanceScheduler;
	healthService: StorageChangeNotifications;
	mayCollect?: (vaultId: string) => Promise<boolean>;
};

export type BlobGc = ReturnType<typeof createBlobGc>;

export function createBlobGc({
	now: readTime, reportError, blobLocks,
	unitOfWork,
	blobStorage,
	objectKeyBuilder,
	maintenanceScheduler,
	healthService,
	mayCollect,
}: Dependencies) {
	async function scheduleAt(dueAt: number, now = readTime()): Promise<void> {
		await maintenanceScheduler.defer("blob_gc", dueAt, now);
	}

	async function scheduleNext(now = readTime()): Promise<number | null> {
		const nextGcAt = readNextGcAt(now);
		if (nextGcAt !== null) {
			await scheduleAt(nextGcAt, now);
		}
		return nextGcAt;
	}

	function readNextGcAt(now = readTime()): number | null {
		return earliestGcDeadline(unitOfWork.stores.gc.readGcDeadlines(now), now);
	}

	async function scheduleNow(now = readTime()): Promise<void> {
		await scheduleAt(now, now);
	}

	async function collectDue(vaultId: string | undefined, options: RunBlobGcOptions): Promise<() => number | null> {
		const effectiveVaultId = unitOfWork.stores.state.readVaultId();
		if (vaultId !== undefined && effectiveVaultId !== null && vaultId !== effectiveVaultId) {
			throw new SyncCoordinatorApplicationError("vault_mismatch");
		}
		if (!effectiveVaultId) {
			return () => null;
		}

		if (mayCollect && !(await mayCollect(effectiveVaultId))) {
			const retryAt = (options.now ?? readTime()) + 60 * 60 * 1000;
			return () => retryAt;
		}
		const now = options.now ?? readTime();
		unitOfWork.stores.versions.expireEntryVersions(now);
		const due = unitOfWork.stores.gc.listCollectibleBlobs(now, GC_BATCH_SIZE);
		let deletedCount = 0;
		try {
			deletedCount = await deleteCollectibleBatch(effectiveVaultId, due, now);
		} catch (error) {
			if (error instanceof BlobObjectBatchDeleteError && error.deletedCount > 0) {
				healthService.notifyStorageStatusChanged();
			}
			throw error;
		}

		unitOfWork.stores.state.recordGcCompleted(now);
		if (options.scheduleHealthFlush ?? true) {
			await maintenanceScheduler.defer("health_summary_flush", now, now);
		}
		if (deletedCount > 0) {
			healthService.notifyStorageStatusChanged();
		}
		return () => readNextGcAt(now);
	}

	async function runGc(vaultId?: string, options: RunBlobGcOptions = {}): Promise<number | null> {
		const nextDeadline = await collectDue(vaultId, options);
		const nextGcAt = nextDeadline();
		if ((options.scheduleNextGc ?? true) && nextGcAt !== null) {
			await scheduleAt(nextGcAt, options.now);
		}
		return nextGcAt;
	}

	function runScheduledGc(now: number) {
		return collectDue(undefined, { now });
	}

	async function collectPurgedBlobs(vaultId: string, blobIds: readonly string[]): Promise<void> {
		if (mayCollect && !(await mayCollect(vaultId))) return;
		const uniqueBlobIds = [...new Set(blobIds)];
		if (uniqueBlobIds.length === 0) {
			return;
		}

		const now = readTime();
		unitOfWork.stores.versions.expireEntryVersions(now);
		unitOfWork.run((stores) => {
			for (const blobId of uniqueBlobIds) markUnpinnedBlobPendingDelete(stores, blobId, now);
		});

		let deletedCount = 0;
		for (let offset = 0; offset < uniqueBlobIds.length; offset += GC_BATCH_SIZE) {
			const batch = uniqueBlobIds.slice(offset, offset + GC_BATCH_SIZE);
			try {
				const collectible = unitOfWork.stores.gc.listCollectibleBlobs(now, batch.length, batch);
				deletedCount += await deleteCollectibleBatch(vaultId, collectible, now);
			} catch (error) {
				if (error instanceof BlobObjectBatchDeleteError) deletedCount += error.deletedCount;
				reportError("[sync-coordinator] immediate purged blob deletion failed", {
					vaultId,
					blobIds: batch,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		await scheduleNext(now);
		await healthService.scheduleSummaryFlush(now);
		if (deletedCount > 0) {
			healthService.notifyStorageStatusChanged();
		}
	}

	async function deleteCollectibleBatch(
		vaultId: string,
		blobs: readonly BlobGcCandidate[],
		now: number,
	): Promise<number> {
		if (blobs.length === 0) {
			return 0;
		}

		const ids = blobs.map(({ blobId }) => blobId);
		return blobLocks.run(ids, async (waited) => {
			// Waiting for another commit, stage or deletion invalidates the selection.
			const candidates = waited ? unitOfWork.stores.gc.listCollectibleBlobs(now, ids.length, ids) : blobs;
			const objects = candidates.filter((blob) => isCollectible(blob, now)).map(({ blobId }) => ({
				blobId,
				key: objectKeyBuilder.blobObjectKey(vaultId, blobId),
			}));
			if (objects.length === 0) return 0;
			const { failedKeys } = await blobStorage.deleteMany(objects.map(({ key }) => key));
			const succeededBlobIds = reclaimedBlobIds(objects, failedKeys);
			const deletedCount =
				succeededBlobIds.length === 0
					? 0
					: unitOfWork.run((stores) => deleteCollectibleBlobRecords(stores, succeededBlobIds, now).length);
			if (failedKeys.length > 0) {
				throw new BlobObjectBatchDeleteError(failedKeys, deletedCount);
			}
			return deletedCount;
		});
	}

	return { scheduleAt, scheduleNext, readNextGcAt, scheduleNow, runGc, runScheduledGc, collectPurgedBlobs };
}

function isCollectible(blob: BlobGcCandidate, now: number): boolean {
	return (
		decideBlobCollection(
			{
				state: blob.state,
				deleteAfter: blob.deleteAfter,
				...blob.referenceFacts,
			},
			now,
		).kind === "collectible"
	);
}
