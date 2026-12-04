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

// Accept revisions on the rejection itself or in nested error details.
export function staleRevisionDirection(
  error: RejectedCommit & { details?: Pick<RejectedCommit, "expectedBaseRevision" | "receivedBaseRevision"> },
): "remote" | "local" | null {
  if (error.code !== "stale_revision") return null;
  const expected = error.expectedBaseRevision ?? error.details?.expectedBaseRevision;
  const received = error.receivedBaseRevision ?? error.details?.receivedBaseRevision;
  if (typeof expected !== "number" || typeof received !== "number") return null;
  if (expected > received) return "remote";
  if (expected < received) return "local";
  return null;
}
