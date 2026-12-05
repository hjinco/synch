import type { MutationContent } from "@synch/sync-engine";
import type { PendingMutationRow } from "../../store/records";
import type { CommitMutationPayload, CommitMutationBatchResult } from "../../remote/realtime/protocol";

export function toCommitPayload(mutation: CommitMutationPayload): CommitMutationPayload {
  return {
    mutationId: mutation.mutationId,
    entryId: mutation.entryId,
    op: mutation.op,
    baseRevision: mutation.baseRevision,
    blobId: mutation.blobId,
    encryptedMetadata: mutation.encryptedMetadata,
  };
}

export type RejectedCommit = Extract<CommitMutationBatchResult, { status: "rejected" }>;

export function mutationContent(row: PendingMutationRow): MutationContent {
  return {
    op: row.op, baseRevision: row.baseRevision, hash: row.hash, blobId: row.blobId,
    baseHash: row.baseHash ?? null, baseBlobId: row.baseBlobId ?? null,
  };
}
