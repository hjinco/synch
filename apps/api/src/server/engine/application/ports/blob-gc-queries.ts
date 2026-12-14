import type { BlobCollectionFacts } from "../../domain/blobs/gc-policy";

export type BlobGcCandidate = BlobCollectionFacts & { blobId: string };
/** Captured in the claim transaction and carried through storage confirmation.
 * Legacy objects have a single key per ID and no physical generation. */
export type DeletionClaim = Readonly<{
	blobId: string;
	storageKey: string;
	generation: null;
}>;

export type DeletedBlob = { blobId: string; sizeBytes: number };

export interface BlobGcQueries {
	readCandidates(ids: readonly string[], now: number): BlobGcCandidate[];
	nextDeadline(now: number): number | null;
	dueBlobIds(now: number, limit: number, retryBefore: number): string[];
	deferProtected(ids: readonly string[], now: number): void;
	claim(ids: readonly string[], retryAt: number): void;
	settle(claims: readonly DeletionClaim[]): DeletedBlob[];
}
