import { and, inArray, not, sql } from "drizzle-orm";
import { blobs } from "../../../db/do";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";
import { pageState } from "./blob-collectability";
import { currentBlobReference, noObjectPins, retainedBlobReference } from "./blob-reference-facts";
import { idBatches } from "./id-batches";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

// Recheck after removing all references in this transaction. The old state
// determines the deadline. Never restart a running grace period. For whole
// blobs, only resume a due pending deletion parked by deferProtected.
export function retireUnpinnedObjects(
  handle: CoordinatorStorageHandle,
  ids: readonly string[],
  now: number,
) {
  let retired = 0;
  for (const batch of idBatches(ids)) {
    const update = handle.db
      .update(blobs)
      .set({
        state: sql`CASE WHEN state = 'live' THEN 'pending_delete' ELSE state END`,
        deleteAfter: sql`CASE WHEN state = 'live' THEN ${now + V3_DELETE_GRACE_MS} ELSE ${now} END`,
      })
      .where(
        and(
          inArray(blobs.blobId, batch),
          sql`((${blobs.kind} <> 'whole' AND ${pageState} IN ('staged', 'live'))
				OR (${blobs.kind} = 'whole' AND ${pageState} = 'pending_delete' AND ${blobs.deleteAfter} IS NULL))`,
          noObjectPins(now),
          not(currentBlobReference()),
          not(retainedBlobReference(now)),
        ),
      );
    retired += runChanges(handle, update);
  }
  return retired;
}
