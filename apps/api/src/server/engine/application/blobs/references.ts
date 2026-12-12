import type { BlobOperationLocks } from "./operation-locks";
import type { CoordinatorStores } from "../ports/unit-of-work";
import { decidePendingDelete, isBlobPinned } from "../../domain/blobs/gc-policy";
import type { BlobAvailability } from "../../domain/replication/entry-policy";
import type { CommitResult, Mutation } from "../../domain/replication/types";

type Stores = Pick<CoordinatorStores, "blobs" | "blobReferences">;

export type CommitReferenceDependencies = {
	blobLocks: BlobOperationLocks;
	blobExists: (vaultId: string, blobId: string) => Promise<boolean>;
};

type CheckReference = (
	mutation: Mutation,
	stores: Stores,
	now: number,
) => BlobAvailability;

function referencedBlobId(mutation: Mutation) {
	return mutation.op === "upsert" ? mutation.blobId : null;
}

/** Protect preflight from restaging. GC skips those IDs, but a purge can
 * still remove history before the transaction checks the reference. */
export function withCommitReferences(
	{ blobLocks, blobExists }: CommitReferenceDependencies,
	vaultId: string,
	mutations: readonly Mutation[],
	commit: (check: CheckReference) => CommitResult,
): Promise<CommitResult> {
	const ids = new Set<string>();
	for (const mutation of mutations) {
		const id = referencedBlobId(mutation);
		if (id) ids.add(id);
	}
	return blobLocks.run(ids, async () => {
		const missing = new Set<string>();
		await Promise.all(Array.from(ids, async (id) => {
			if (!(await blobExists(vaultId, id))) missing.add(id);
		}));
		return commit((mutation, stores, now) => {
			const id = referencedBlobId(mutation);
			if (!id) return "available";
			if (missing.has(id)) return "missing_object";
			// History may have been purged while object preflight was in flight.
			return blobAvailability(stores, id, now);
		});
	});
}

/** Logical deletion takes effect before the storage batch runs. */
export function blobAvailability(stores: Stores, id: string, now: number): BlobAvailability {
	const blob = stores.blobs.readBlob(id);
	if (!blob) return "missing_row";
	if (blob.state === "deleting") return "missing_object";
	if (blob.state === "pending_delete" && !isBlobPinned(stores.blobReferences.read(id, now))) {
		return "missing_object";
	}
	return "available";
}

/** Called after the current entry has been written in the same transaction. */
export function replaceBlobReference(
	stores: Stores,
	releasedBlobId: string | null,
	nextBlobId: string | null,
	now: number,
): number | null {
	if (nextBlobId) {
		stores.blobs.updateState(nextBlobId, "live", null);
	}
	// Replacing the current reference starts retirement even when history
	// still pins the ciphertext. GC separately waits for that history to expire.
	if (releasedBlobId && !stores.blobReferences.read(releasedBlobId, now).hasCurrentReference) {
		stores.blobs.updateState(releasedBlobId, "pending_delete", now);
		return now;
	}
	return null;
}

export function enqueueBlobDeletion(
	stores: Stores & Pick<CoordinatorStores, "maintenance">,
	blobId: string,
	now: number,
) {
	const blob = stores.blobs.readBlob(blobId);
	if (!blob) return;
	const decision = decidePendingDelete({ ...blob, ...stores.blobReferences.read(blobId, now) }, now);
	if (decision.kind !== "mark_pending_delete") return;
	stores.blobs.updateState(blobId, "pending_delete", decision.deleteAfter);
	stores.maintenance.enqueueEarlier("blob_gc", now, now);
}
