import type { BlobLifecycleFacts } from "../../domain/blobs/lifecycle";
import type { V3Kind } from "../../domain/blobs/model";

export type BlobGcCandidate = BlobLifecycleFacts & {
  blobId: string;
  kind: "whole" | V3Kind;
  storageGeneration: string | null;
  hasIncomingEdge: boolean;
  hasActiveTransfer: boolean;
  ioUntil: number | null;
};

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
  expireTransfers(now: number, limit: number): ExpiredTransfer[];
  dueBlobIds(now: number, limit: number, retryBefore: number): string[];
  deferProtected(ids: readonly string[], now: number): void;
  claim(ids: readonly string[], retryAt: number): void;
  /** Returns the parents still awaiting detachment. */
  detach(parentIds: readonly string[], budget: number, now: number): ReadonlySet<string>;
  settle(claims: readonly DeletionClaim[]): DeletedBlob[];
}
