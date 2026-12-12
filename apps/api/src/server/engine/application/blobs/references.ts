import type { BlobOperationLocks } from "./operation-locks";
import type { CoordinatorStores } from "../ports/unit-of-work";
import { decidePendingDelete } from "../../domain/blobs/gc-policy";
import type { BlobAvailability } from "../../domain/replication/entry-policy";
import type { CommitResult, Mutation } from "../../domain/replication/types";

type Stores = Pick<CoordinatorStores, "blobs" | "blobReferences">;

export type CommitReferenceDependencies = {
	blobLocks: BlobOperationLocks;
	blobExists: (vaultId: string, blobId: string) => Promise<boolean>;
};

type CheckReference = (mutation: Mutation, stores: Stores) => BlobAvailability;

function referencedBlobId(mutation: Mutation) {
	return mutation.op === "upsert" ? mutation.blobId : null;
}

/** Hold the same locks as GC from object preflight through reference replacement.
 * Consult the transaction's current rows only after resolving replays and conflicts. */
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
		return commit((mutation, stores) => {
			const id = referencedBlobId(mutation);
			if (!id) return "available";
			if (missing.has(id)) return "missing_object";
			return stores.blobs.readBlob(id) ? "available" : "missing_row";
		});
	});
}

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
	stores: Stores,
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
