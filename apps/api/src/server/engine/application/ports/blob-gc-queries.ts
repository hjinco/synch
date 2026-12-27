import type { BlobGcCandidate } from "../../domain/gc/planner";

/** The physical identity must survive the await between claim and settlement. */
export type DeletionClaim = Readonly<{
	blobId: string;
	storageKey: string;
	generation: string | null;
}>;

export type DeletedBlob = { blobId: string; sizeBytes: number };

export type ExpiredTransfer = {
	transferId: string;
	userId: string;
	localVaultId: string;
	readRootId?: string;
};

export interface BlobGcQueries {
	readCandidates(ids: readonly string[], now: number): BlobGcCandidate[];
	nextDeadline(now: number): number | null;
	retryCount(): number;
	expireTransfers(cutoff: number, limit: number, retiredAt?: number): ExpiredTransfer[];
	dueBlobIds(now: number, limit: number, retryBefore: number): string[];
	deferProtected(ids: readonly string[], now: number): void;
	claim(ids: readonly string[], retryAt: number): void;
	/** Returns the parents still awaiting detachment. */
	detach(parentIds: readonly string[], budget: number, cutoff: number, now: number): ReadonlySet<string>;
	settle(claims: readonly DeletionClaim[]): DeletedBlob[];
}
