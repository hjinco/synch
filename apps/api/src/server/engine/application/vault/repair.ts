import type { BlobOperationLocks } from "../blobs/operation-locks";
import { claimForDeletion, settleDeletion } from "../blobs/accounting";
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
	deleteObject: (vaultId: string, blobId: string) => Promise<void>;
	gc: Pick<BlobGc, "readNextGcAt" | "scheduleNow">;
};

export async function repairSyncState(
	{ unitOfWork, blobLocks, deleteObject, gc, now: readTime, reportError }: Dependencies,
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
		await blobLocks.run([blob.blobId], async () => {
			const current = unitOfWork.stores.blobs.readBlob(blob.blobId);
			if (current?.state !== "staged" || current.lastUploadedAt > now - STAGED_BLOB_STALE_MS) return;
			const claims = unitOfWork.run(stores => claimForDeletion(stores, [blob.blobId], now));
			if (!claims.length) {
				issue = "referenced_staged_blob";
				return;
			}

			try {
				await deleteObject(vaultId, blob.blobId);
				unitOfWork.run(stores => settleDeletion(stores, claims));
			} catch (error) {
				reportError("[sync-repair] blob object deletion failed", {
					vaultId,
					blobId: blob.blobId,
					error: error instanceof Error ? error.message : String(error),
				});
				issue = "blob_storage_delete_failed";
				return;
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
