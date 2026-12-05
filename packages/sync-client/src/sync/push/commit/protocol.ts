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
