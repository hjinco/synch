import type { BlobObjectKeyBuilder, BlobObjectRepository } from "../ports/blob-objects";
import type { BlobOperationLocks } from "../blobs/operation-locks";
import type { DeletionClaim } from "../ports/blob-gc-queries";
import { claimForDeletion, DeletionKeyError, settleDeletion } from "../blobs/accounting";
import type { BlobGc } from "../blobs/gc";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { assessRepair, finishRepair, MAX_REPAIRABLE_STALE_STAGED_BLOBS, type SyncRepairResult } from "../../domain/vault-health/repair-policy";
import type { ReportError } from "../ports/runtime";

type Dependencies = {
	blobLocks: BlobOperationLocks;
	now: () => number;
	reportError: ReportError;
	unitOfWork: CoordinatorUnitOfWork<"blobs" | "state" | "gc" | "maintenance">;
	objectKeyBuilder: BlobObjectKeyBuilder;
	blobStorage: Pick<BlobObjectRepository, "delete">;
	gc: Pick<BlobGc, "readNextGcAt" | "scheduleNow">;
};

export async function repairSyncState(
	{ unitOfWork, blobLocks, objectKeyBuilder, blobStorage, gc, now: readTime, reportError }: Dependencies,
	vaultId: string,
): Promise<SyncRepairResult> {
	if (!unitOfWork.stores.state.vaultStateExistsFor(vaultId)) {
		return {
			status: "not_paused",
			deletedStagedBlobCount: 0,
			remainingStaleStagedBlobCount: 0,
			nextGcAt: null,
			pause: null,
		};
	}

	const now = readTime();
	const pause = unitOfWork.stores.state.readSyncPause();
	const staleBlobs = unitOfWork.stores.blobs.listStaleStagedBlobs(
		now - STAGED_BLOB_STALE_MS,
		MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1,
	);

	const blocked = assessRepair(pause, staleBlobs.length);
	if (blocked) return blocked;

	let deletedStagedBlobCount = 0;
	let issue: SyncRepairResult["issue"];
	function deletionFailed(blobId: string, error: unknown) {
		reportError("[sync-repair] blob object deletion failed", {
			vaultId,
			blobId,
			error: error instanceof Error ? error.message : String(error),
		});
		issue = "blob_storage_delete_failed";
	}

	for (const blob of staleBlobs) {
		await blobLocks.run([blob.blobId], async () => {
			const current = unitOfWork.stores.blobs.readBlob(blob.blobId);
			if (current?.state !== "staged" || current.lastUploadedAt > now - STAGED_BLOB_STALE_MS) return;
			let claim: DeletionClaim | undefined;
			try {
				[claim] = unitOfWork.run(stores => claimForDeletion(stores, [blob.blobId],
					id => objectKeyBuilder.blobObjectKey(vaultId, id), now));
			} catch (error) {
				if (!(error instanceof DeletionKeyError)) throw error;
				return deletionFailed(blob.blobId, error);
			}
			if (!claim) {
				issue = "referenced_staged_blob";
				return;
			}

			try {
				await blobStorage.delete(claim.storageKey);
				unitOfWork.run(stores => settleDeletion(stores, [claim]));
			} catch (error) {
				return deletionFailed(blob.blobId, error);
			}

			deletedStagedBlobCount += 1;
		});
	}

	const remainingStaleBlobs = unitOfWork.stores.blobs.listStaleStagedBlobs(
		now - STAGED_BLOB_STALE_MS,
		MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1,
	);
	const nextGcAt = gc.readNextGcAt(now);

	// Retry unfinished deletes via the same durable scheduler.
	await gc.scheduleNow(now);

	const result = finishRepair(pause, deletedStagedBlobCount, remainingStaleBlobs.length, nextGcAt, issue);
	if (pause && result.status === "repaired") unitOfWork.stores.state.clearSyncPause();
	return result;
}
