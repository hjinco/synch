import type { BlobReferenceFacts, BlobState } from "./model";

export type V2BlobFacts =
	| { state: Exclude<BlobState, "pending_delete">; deleteAfter: number | null }
	| { state: "pending_delete"; references: BlobReferenceFacts };

/** V2 exposes staged uploads. Only a retiring object needs a current entry
 * or unexpired history. Additional GC protections must never grant access. */
function visibleV2Blob(blob: V2BlobFacts): boolean {
	switch (blob.state) {
		case "live":
		case "staged":
			return true;
		case "pending_delete":
			return blob.references.hasCurrentReference || blob.references.hasRetainedHistory;
		default:
			// SQLite can contain a state introduced by a newer server.
			return false;
	}
}

/** The download handler fetches the object only after this decision. */
export function canReadV2Blob(blob: V2BlobFacts | null): boolean {
	return blob !== null && visibleV2Blob(blob);
}
