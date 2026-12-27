import { and, inArray, not, sql } from "drizzle-orm";
import { blobs } from "../../../db/do";
import { V3_DELETE_GRACE_MS } from "../../domain/gc/policy";
import { pageState } from "./blob-collectability";
import { currentBlobReference, noObjectPins, retainedBlobReference } from "./blob-reference-facts";
import { idBatches } from "./id-batches";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

// Recheck after removing all references in this transaction. The old state
// determines the deadline. Never restart a running grace period. For whole
// blobs, only resume a due pending deletion parked by deferProtected.
// A policy delay must not consume a newly retired object's grace period.
export function retireUnpinnedObjects(handle: CoordinatorStorageHandle, ids: readonly string[], cutoff: number, retiredAt = cutoff) {
	let retired = 0;
	for (const batch of idBatches(ids)) {
		const update = handle.db.update(blobs).set({
			state: sql`CASE WHEN state = 'live' THEN 'pending_delete' ELSE state END`,
			deleteAfter: sql`CASE WHEN state = 'live' THEN ${retiredAt + V3_DELETE_GRACE_MS} ELSE ${cutoff} END`,
		}).where(and(
			inArray(blobs.blobId, batch),
			sql`((${blobs.kind} <> 'whole' AND ${pageState} IN ('staged', 'live'))
				OR (${blobs.kind} = 'whole' AND ${pageState} = 'pending_delete' AND ${blobs.deleteAfter} IS NULL))`,
			noObjectPins(cutoff),
			not(currentBlobReference()),
			not(retainedBlobReference(cutoff)),
		));
		retired += runChanges(handle, update);
	}
	return retired;
}
