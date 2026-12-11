import type { BlobReferenceFacts } from "../../domain/blobs/gc-policy";
import type { BlobRow } from "../../domain/blobs/model";

export type BlobGcCandidate = BlobRow & { referenceFacts: BlobReferenceFacts };
/** SQL prefilters collectible candidates before LIMIT; facts remain explicit for domain validation. */
export interface BlobGcQueries {
	listCollectibleBlobs(now: number, limit: number, blobIds?: readonly string[]): BlobGcCandidate[];
	readGcDeadlines(now: number): readonly number[];
}
