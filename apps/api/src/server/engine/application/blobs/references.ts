import type { CoordinatorStores } from "../ports/unit-of-work";
import { decidePendingDelete } from "../../domain/blobs/gc-policy";

type Stores = Pick<CoordinatorStores, "blobs" | "blobReferences">;

/** Called after the current entry has been written in the same transaction. */
export function replaceBlobReference(
	stores: Stores,
	releasedBlobId: string | null,
	nextBlobId: string | null,
	now: number,
): void {
	if (nextBlobId) {
		stores.blobs.updateState(nextBlobId, "live", null);
	}
	// Replacing the current reference starts retirement even when history
	// still pins the ciphertext. GC separately waits for that history to expire.
	if (releasedBlobId && !stores.blobReferences.read(releasedBlobId, now).hasCurrentReference) {
		stores.blobs.updateState(releasedBlobId, "pending_delete", now);
	}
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
			deleteAfter: blob.deleteAfter,
			...stores.blobReferences.read(blobId, now),
		},
		now,
	);
	if (decision.kind === "mark_pending_delete")
		stores.blobs.updateState(blobId, "pending_delete", decision.deleteAfter);
}
