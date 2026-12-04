import type { CoordinatorStores } from "../storage/unit-of-work";
import type { BlobRow } from "../storage/models";
import { isBlobPinned } from "./gc-policy";

/** Must run inside the transaction that removed these rows. */
export function accountForDeletedBlobs(
	state: Pick<CoordinatorStores["state"], "adjustStorageUsedBytes">,
	deleted: readonly BlobRow[],
): void {
	const bytes = deleted.reduce((total, blob) => total + blob.size_bytes, 0);
	if (bytes > 0) state.adjustStorageUsedBytes(-bytes);
}

export function deleteUnreferencedStagedBlob(
	stores: Pick<CoordinatorStores, "blobs" | "blobReferences" | "state">,
	blobId: string,
	now: number,
): "missing" | "referenced" | "deleted" {
	const blob = stores.blobs.readBlob(blobId);
	if (!blob) return "missing";
	if (blob.state !== "staged" || isBlobPinned(stores.blobReferences.read(blobId, now)))
		return "referenced";
	const deleted = stores.blobs.deleteBlobRecord(blobId, "staged");
	accountForDeletedBlobs(stores.state, deleted);
	return deleted.length > 0 ? "deleted" : "missing";
}

export function deleteCollectibleBlobRecords(
	stores: Pick<CoordinatorStores, "blobs" | "state">,
	blobIds: readonly string[],
	now: number,
): BlobRow[] {
	const deleted = stores.blobs.deleteCollectibleBlobs(blobIds, now);
	accountForDeletedBlobs(stores.state, deleted);
	return deleted;
}
