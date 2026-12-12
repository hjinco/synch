import type { BlobCollectionFacts } from "../../domain/blobs/gc-policy";

export type BlobGcCandidate = BlobCollectionFacts & { blobId: string };
export type DeletedBlob = { blobId: string; sizeBytes: number };

export interface BlobGcQueries {
	readCandidates(ids: readonly string[], now: number): BlobGcCandidate[];
	nextDeadline(now: number): number | null;
	dueBlobIds(now: number, limit: number, retryBefore: number): string[];
	deferProtected(ids: readonly string[], now: number): void;
	claim(ids: readonly string[], retryAt: number): void;
	settle(ids: readonly string[]): DeletedBlob[];
}
