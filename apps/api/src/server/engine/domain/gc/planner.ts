import type { BlobLifecycleFacts } from "../blobs/lifecycle";
import type { BlobRow } from "../blobs/model";
import { compareIds } from "../identity";
import { decideBlobCollection } from "./policy";

export type BlobGcCandidate = BlobLifecycleFacts & Pick<BlobRow, "blobId" | "kind" | "storageGeneration" | "ioUntil"> & {
	hasIncomingEdge: boolean;
	hasActiveTransfer: boolean;
};

export type GcTrigger = "idle" | "manual" | "pressure";

export type GcWindow = Readonly<{ cutoff: number; retryBefore: number }>;

export function gcWindow(trigger: GcTrigger, cutoff: number): GcWindow {
	// Manual cleanup may retry a claim immediately, never shorten a new object's grace.
	return { cutoff, retryBefore: trigger === "manual" ? Number.MAX_SAFE_INTEGER : cutoff };
}

// Restore the SQL page order after filtering locked IDs and reading facts in batches.
function compareCandidates(a: BlobGcCandidate, b: BlobGcCandidate) {
	return (a.deleteAfter ?? -Infinity) - (b.deleteAfter ?? -Infinity) || compareIds(a.blobId, b.blobId);
}

export function planBlobDeletion(candidates: readonly BlobGcCandidate[], cutoff: number, retryBefore?: number) {
	const claims: BlobGcCandidate[] = [];
	const deferred: string[] = [];
	for (const row of candidates.toSorted(compareCandidates)) {
		if (decideBlobCollection(row, cutoff, retryBefore).kind === "collectible") claims.push(row);
		else deferred.push(row.blobId);
	}
	return { claims, deferred };
}
