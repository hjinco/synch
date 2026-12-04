import type { CoordinatorStores } from "../storage/unit-of-work";
import { decidePendingDelete } from "./gc-policy";

type Stores = Pick<CoordinatorStores, "blobs" | "blobReferences">;

/** Called after the current entry has been written in the same transaction. */
export function replaceBlobReference(
	stores: Stores,
	currentBlobId: string | null,
	nextBlobId: string | null,
	now: number,
): void {
	if (nextBlobId) {
		stores.blobs.updateState(nextBlobId, "live", null);
	}
	// Replacing the current reference starts retirement even when history
	// still pins the ciphertext. GC separately waits for that history to expire.
	if (
		currentBlobId &&
		currentBlobId !== nextBlobId &&
		!stores.blobReferences.read(currentBlobId, now).hasCurrentReference
	) {
		stores.blobs.updateState(currentBlobId, "pending_delete", now);
	}
}

export function prepareBlobReference(stores: Stores, blobId: string, deleteAfter: number): boolean {
	const blob = stores.blobs.readBlob(blobId);
	if (!blob) return false;
	if (blob.state === "pending_delete") stores.blobs.updateState(blobId, "staged", deleteAfter);
	return true;
}

export function markUnpinnedBlobPendingDelete(
	stores: Pick<CoordinatorStores, "blobs" | "blobReferences">,
	blobId: string,
	now: number,
): void {
	const blob = stores.blobs.readBlob(blobId);
	if (!blob) return;
	const decision = decidePendingDelete(
		{
			state: blob.state,
			deleteAfter: blob.delete_after,
			...stores.blobReferences.read(blobId, now),
		},
		now,
	);
	if (decision.kind === "mark_pending_delete")
		stores.blobs.updateState(blobId, "pending_delete", decision.deleteAfter);
}
