import type { CoordinatorStores } from "../ports/unit-of-work";
import { decideBlobReferenceChange, type BlobReferenceChange } from "../../domain/blobs/lifecycle";

type Stores = Pick<CoordinatorStores, "blobReferences"> & {
  blobs: Pick<CoordinatorStores["blobs"], "readBlob" | "updateState">;
};

function applyReferenceChange(
  stores: Stores,
  blobId: string,
  change: BlobReferenceChange,
  now: number,
): number | null {
  const decision = decideBlobReferenceChange(change, now);
  if (decision.kind === "retain") return null;
  stores.blobs.updateState(blobId, decision.state, decision.deleteAfter);
  return decision.deleteAfter;
}

/** Called after the current entry has been written in the same transaction. */
export function replaceBlobReference(
  stores: Stores,
  releasedBlobId: string | null,
  promoteWholeId: string | null,
  now: number,
): number | null {
  if (promoteWholeId) applyReferenceChange(stores, promoteWholeId, { kind: "attach" }, now);
  if (!releasedBlobId) return null;
  if (stores.blobs.readBlob(releasedBlobId)?.kind !== "whole") {
    stores.blobReferences.retireUnpinned([releasedBlobId], now);
    return now;
  }
  return applyReferenceChange(
    stores,
    releasedBlobId,
    {
      kind: "release",
      references: stores.blobReferences.read(releasedBlobId, now),
    },
    now,
  );
}

export function enqueueBlobDeletion(
  stores: Stores & Pick<CoordinatorStores, "maintenance">,
  blobId: string,
  now: number,
) {
  const blob = stores.blobs.readBlob(blobId);
  if (!blob || blob.kind !== "whole") return;
  const deadline = applyReferenceChange(
    stores,
    blobId,
    {
      kind: "request_deletion",
      facts: { ...blob, ...stores.blobReferences.read(blobId, now) },
    },
    now,
  );
  if (deadline !== null) stores.maintenance.enqueueEarlier("blob_gc", now, now);
}

/** Run inside the purge transaction. The indexed version rows identify the
 * affected blobs, so recompute their deadlines before removing the rows. */
export function purgeEntryHistory(
  stores: Pick<CoordinatorStores, "versions" | "blobReferences">,
  entryId: string,
  now: number,
) {
  stores.blobReferences.retireForHistoryPurge(entryId, now);
  stores.versions.deleteEntryVersions(entryId);
}
