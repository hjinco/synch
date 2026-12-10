import { deleteUnreferencedStagedBlob } from "../blobs/accounting";
import type { BlobGc } from "../blobs/gc";
import { isStaleStagedBlobPauseReason, STAGED_BLOB_STALE_MS } from "../blobs/policy";
import type { CoordinatorUnitOfWork } from "../storage/unit-of-work";
import type { SyncPauseState } from "./state";

export const MAX_REPAIRABLE_STALE_STAGED_BLOBS = 100;

export type SyncRepairIssue =
	| "unsupported_pause_reason"
	| "referenced_staged_blob"
	| "blob_storage_delete_failed"
	| "repair_limit_exceeded";

export type SyncRepairResult = {
	status: "repaired" | "not_paused" | "manual_repair_required";
	deletedStagedBlobCount: number;
	remainingStaleStagedBlobCount: number;
	nextGcAt: number | null;
	pause: SyncPauseState | null;
	issue?: SyncRepairIssue;
};

type Dependencies = {
	unitOfWork: CoordinatorUnitOfWork<"blobs" | "blobReferences" | "state">;
	deleteObject: (vaultId: string, blobId: string) => Promise<void>;
	gc: Pick<BlobGc, "readNextGcAt" | "scheduleNow">;
};

export async function repairSyncState(
	{ unitOfWork, deleteObject, gc }: Dependencies,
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

	const now = Date.now();
	const pause = unitOfWork.stores.state.readSyncPause();
	const staleBlobs = unitOfWork.stores.blobs.listStaleStagedBlobs(
		now - STAGED_BLOB_STALE_MS,
		MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1,
	);

	if (pause && !isStaleStagedBlobPauseReason(pause.reason)) {
		return repairRequiredResult(pause, staleBlobs.length, null, "unsupported_pause_reason");
	}

	if (staleBlobs.length > MAX_REPAIRABLE_STALE_STAGED_BLOBS) {
		return repairRequiredResult(pause, staleBlobs.length, null, "repair_limit_exceeded");
	}

	let deletedStagedBlobCount = 0;
	let issue: SyncRepairResult["issue"];
	for (const blob of staleBlobs) {
		// Drop the staged row first so a concurrent commit cannot mark the
		// blob live after its object has already been deleted. A leftover
		// object is recoverable; a live entry pointing at missing ciphertext
		// is not.
		const metadataResult = unitOfWork.run((stores) =>
			deleteUnreferencedStagedBlob(stores, blob.blob_id, now),
		);
		if (metadataResult === "referenced") {
			issue = "referenced_staged_blob";
			continue;
		}

		try {
			await deleteObject(vaultId, blob.blob_id);
		} catch (error) {
			console.error("[sync-repair] blob object deletion failed", {
				vaultId,
				blobId: blob.blob_id,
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

	if (issue || remainingStaleBlobs.length > 0) {
		return repairRequiredResult(
			pause,
			remainingStaleBlobs.length,
			nextGcAt,
			issue ?? "referenced_staged_blob",
			deletedStagedBlobCount,
		);
	}

	if (pause) {
		unitOfWork.stores.state.clearSyncPause();
	}

	return {
		status: pause || deletedStagedBlobCount > 0 ? "repaired" : "not_paused",
		deletedStagedBlobCount,
		remainingStaleStagedBlobCount: 0,
		nextGcAt,
		pause: null,
	};
}

function repairRequiredResult(
	pause: SyncPauseState | null,
	remainingStaleStagedBlobCount: number,
	nextGcAt: number | null,
	issue: NonNullable<SyncRepairResult["issue"]>,
	deletedStagedBlobCount = 0,
): SyncRepairResult {
	return {
		status: "manual_repair_required",
		deletedStagedBlobCount,
		remainingStaleStagedBlobCount,
		nextGcAt,
		pause,
		issue,
	};
}
