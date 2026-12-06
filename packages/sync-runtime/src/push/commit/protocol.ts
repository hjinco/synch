import type { MutationContent } from "../planning/types";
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

// Validate the whole reply before releasing staged blobs or changing any local entry.
export function matchCommitResults(
  batch: readonly Pick<CommitMutationPayload, "mutationId" | "entryId" | "baseRevision">[],
  results: readonly CommitMutationBatchResult[],
): CommitMutationBatchResult[] {
  const byId = new Map(results.map(result => [result.mutationId, result]));
  if (byId.size !== results.length) throw new Error("Duplicate push commit result.");
  const matched = batch.map(({ mutationId, entryId, baseRevision }) => {
    const result = byId.get(mutationId);
    if (!result) throw new Error(`Commit batch did not include ${mutationId}.`);
    byId.delete(mutationId);
    if (result.entryId !== entryId) throw new Error("Push commit result belongs to another entry.");
    if (result.status === "accepted") {
      // The encrypted metadata authenticates exactly the next revision.
      if (!Number.isSafeInteger(result.revision) || result.revision !== baseRevision + 1) {
        throw new Error("Invalid accepted push revision.");
      }
      if (!Number.isSafeInteger(result.cursor) || result.cursor < 0) {
        throw new Error("Invalid accepted push cursor.");
      }
    } else if (result.status !== "rejected" || typeof result.code !== "string") {
      throw new Error("Invalid push commit result.");
    }
    return result;
  });
  if (byId.size) throw new Error("Unexpected push commit result.");
  return matched;
}
