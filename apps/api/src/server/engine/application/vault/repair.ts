import { deleteUnreferencedStagedBlob } from "../blobs/accounting";
import type { BlobGc } from "../blobs/gc";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { assessRepair, finishRepair, MAX_REPAIRABLE_STALE_STAGED_BLOBS, type SyncRepairResult } from "../../domain/vault-health/repair-policy";
import type { ReportError } from "../ports/runtime";

type Dependencies = {
	now: () => number;
	reportError: ReportError;
	unitOfWork: CoordinatorUnitOfWork<"blobs" | "blobReferences" | "state">;
	deleteObject: (vaultId: string, blobId: string) => Promise<void>;
	gc: Pick<BlobGc, "readNextGcAt" | "scheduleNow">;
};

export async function repairSyncState(
	{ unitOfWork, deleteObject, gc, now: readTime, reportError }: Dependencies,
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
	for (const blob of staleBlobs) {
		// Drop the staged row first so a concurrent commit cannot mark the
		// blob live after its object has already been deleted. A leftover
		// object is recoverable; a live entry pointing at missing ciphertext
		// is not.
		const metadataResult = unitOfWork.run((stores) =>
			deleteUnreferencedStagedBlob(stores, blob.blobId, now),
		);
		if (metadataResult === "referenced") {
			issue = "referenced_staged_blob";
			continue;
		}

		try {
			await deleteObject(vaultId, blob.blobId);
		} catch (error) {
			reportError("[sync-repair] blob object deletion failed", {
				vaultId,
				blobId: blob.blobId,
				error: error instanceof Error ? error.message : String(error),
			});
			issue = "blob_storage_delete_failed";
			continue;
		}

		if (metadataResult === "deleted") {
			deletedStagedBlobCount += 1;
		}
	}

	const remainingStaleBlobs = unitOfWork.stores.blobs.listStaleStagedBlobs(
		now - STAGED_BLOB_STALE_MS,
		MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1,
	);
	const nextGcAt = gc.readNextGcAt(now);

	// Re-arm the shared GC job after repair. The scheduler buckets this to
	// the next alarm boundary and the normal GC handler will remove the job
	// or compute the next real deadline.
	await gc.scheduleNow(now);

	const result = finishRepair(pause, deletedStagedBlobCount, remainingStaleBlobs.length, nextGcAt, issue);
	if (pause && result.status === "repaired") unitOfWork.stores.state.clearSyncPause();
	return result;
}
