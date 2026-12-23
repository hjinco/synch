import { metadataEnvelope } from "./metadata-envelope";
import { canonicalId } from "../identity";
import type { CommitMutationAcceptedBatchResult, Mutation } from "./types";

export type ContentRef = {
  rootKind: "whole" | "block" | "manifest";
  rootId: string;
};

export type V3Mutation = Omit<Mutation, "blobId"> & {
  contentRef: ContentRef | null;
  transferId?: string;
  versionId?: string;
};

export type V3Accepted = CommitMutationAcceptedBatchResult & {
  restoredFromVersionId?: string;
  restoredFromRevision?: number;
};

export type V3Rejected = {
  status: "rejected";
  mutationId: string;
  entryId: string;
  code:
    | "mutation_conflict"
    | "stale_revision"
    | "invalid_upload"
    | "upload_expired"
    | "upload_not_sealed"
    | "not_found"
    | "version_mismatch"
    | "invalid_reference"
    | "metadata_too_large";
  message: string;
  expectedBaseRevision?: number;
  receivedBaseRevision?: number;
};

export type V3CommitResult = {
  cursor: number;
  broadcastCursor: number | null;
  results: (V3Accepted | V3Rejected)[];
};

export const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_COMMIT_MUTATIONS = 100;

// SQLite text must round-trip exactly as fingerprinted, even for a JSON
// string containing an escaped lone surrogate or an embedded NUL.
function validMetadata(value: unknown) {
  return (
    typeof value === "string" &&
    value.isWellFormed() &&
    !value.includes("\0") &&
    metadataEnvelope(value) === "v3"
  );
}

/** Reject mixed protocol batches before applying any member, even a delete. */
function validV3Mutation(mutation: V3Mutation) {
  const {
    mutationId,
    entryId,
    baseRevision,
    encryptedMetadata,
    contentRef,
    op,
    transferId,
    versionId,
  } = mutation;
  if (
    !canonicalId(mutationId) ||
    !canonicalId(entryId) ||
    !validMetadata(encryptedMetadata) ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0 ||
    baseRevision === Number.MAX_SAFE_INTEGER
  )
    return false;
  if (versionId !== undefined && (!canonicalId(versionId) || transferId !== undefined))
    return false;
  if (op === "delete") return contentRef === null && transferId === undefined;
  if (op !== "upsert" || !contentRef || !canonicalId(contentRef.rootId)) return false;
  if (contentRef.rootKind === "whole") return transferId === undefined;
  return (
    (contentRef.rootKind === "block" || contentRef.rootKind === "manifest") &&
    (transferId === undefined || canonicalId(transferId))
  );
}

// A socket can wait in the queue or finish uploading before committing.
// Only snapshots created here may skip validation on entry to the engine.
const snapshots = new WeakSet<V3Mutation>();

export function snapshotV3Mutation(input: V3Mutation): V3Mutation | null {
  if (snapshots.has(input)) return input;
  if (!input || typeof input !== "object" || "blobId" in input) return null;
  const ref = input.contentRef;
  if (ref !== null && (!ref || typeof ref !== "object" || "blobId" in ref)) return null;
  const mutation = { ...input, contentRef: ref && { ...ref } };
  if (!validV3Mutation(mutation)) return null;
  if (mutation.contentRef) Object.freeze(mutation.contentRef);
  snapshots.add(Object.freeze(mutation));
  return mutation;
}

/** A stable tuple binds both the operation and its proof, independently
 * of transport request IDs, property order and serialization details. */
export function canonicalMutation(m: V3Mutation) {
  return JSON.stringify([
    m.mutationId,
    m.entryId,
    m.baseRevision,
    m.op,
    m.contentRef?.rootKind ?? null,
    m.contentRef?.rootId ?? null,
    m.transferId ?? null,
    m.versionId ?? null,
    m.encryptedMetadata,
  ]);
}
