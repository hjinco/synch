import { metadataEnvelope } from "./metadata-envelope";
import type { PublicationStatus } from "../blobs/access-policy";
import { captureEntryHistory, type MutationOrigin } from "./history-policy";
import {
  revisionConflict,
  type CurrentEntry,
  type EntryVersionCapture,
  type CommittedEntry,
  type MutationHead,
} from "./revision";
import type {
  CommitMutationAcceptedBatchResult,
  CommitMutationRejectedBatchResult,
  EntryAuthor,
  Mutation,
} from "./types";

export type EntryMutationDecision =
  | CommitMutationRejectedBatchResult
  | { status: "replayed"; result: CommitMutationAcceptedBatchResult }
  | {
      status: "apply";
      entry: CommittedEntry;
      history: EntryVersionCapture | null;
      result: CommitMutationAcceptedBatchResult;
      promoteWholeId: string | null;
      releasedBlobId: string | null;
    };

type MutationFacts = {
  mutation: Mutation;
  current: CurrentEntry | null;
  blob: PublicationStatus;
  cursor: number;
  author: EntryAuthor;
  now: number;
  versionExpiresAt: number;
  origin: MutationOrigin;
};

export function resolveMutationReplay(
  mutation: Mutation,
  current: MutationHead | null,
  duplicate: boolean,
): Exclude<EntryMutationDecision, { status: "apply" }> | null {
  const { entryId, mutationId } = mutation;
  const rejected = { status: "rejected", entryId, mutationId } as const;
  if (duplicate) {
    return {
      ...rejected,
      code: "duplicate_mutation_id",
      message: `duplicate mutation id ${mutationId} in batch`,
    };
  }
  if (current?.lastMutationId === mutationId) {
    return {
      status: "replayed",
      result: {
        status: "accepted",
        entryId,
        mutationId,
        revision: current.revision,
        cursor: current.updatedSeq,
      },
    };
  }
  return null;
}

export function rejectStaleMutation(
  mutation: Mutation,
  current: CurrentEntry | null,
): CommitMutationRejectedBatchResult | null {
  const conflict = revisionConflict(current, mutation.baseRevision);
  return conflict && { ...conflict, entryId: mutation.entryId, mutationId: mutation.mutationId };
}

export function decideNewEntryMutation(
  input: MutationFacts,
): Exclude<EntryMutationDecision, { status: "replayed" }> {
  const { entryId, mutationId, op, blobId } = input.mutation;
  const rejected = { status: "rejected", entryId, mutationId } as const;
  // A legacy edit cannot replace a revision whose metadata it cannot authenticate.
  if (input.current && metadataEnvelope(input.current.encryptedMetadata) !== "legacy") {
    return { ...rejected, code: "commit_failed", message: "this revision requires sync v3" };
  }
  if (op === "upsert" && blobId && input.blob === "missing_object") {
    return { ...rejected, code: "blob_not_found", message: `blob ${blobId} is not available` };
  }
  if (op === "upsert" && blobId && input.blob === "missing_row") {
    return { ...rejected, code: "blob_not_staged", message: `blob ${blobId} was not staged` };
  }
  return planEntryChange(input, { replay: "entry", promoteWhole: input.blob !== "already_live" });
}

/** Both protocols share revision, cursor and history rules after authorization. */
export function planEntryChange(
  input: Omit<MutationFacts, "blob">,
  { replay, promoteWhole }: { replay: "entry" | "receipt"; promoteWhole: boolean },
): Extract<EntryMutationDecision, { status: "apply" }> {
  const { current, mutation, author, now } = input;
  const { entryId, mutationId } = mutation;
  const deleted = mutation.op === "delete";
  const blobId = deleted ? null : mutation.blobId;
  const entry: CommittedEntry = {
    entryId,
    revision: mutation.baseRevision + 1,
    blobId,
    deleted,
    encryptedMetadata: mutation.encryptedMetadata,
    updatedSeq: input.cursor + 1,
    updatedAt: now,
    updatedByUserId: author.userId,
    updatedByLocalVaultId: author.localVaultId,
    lastMutationId: replay === "entry" ? mutationId : null,
  };
  return {
    status: "apply",
    entry,
    history: captureEntryHistory(current, entry, input.origin, input.versionExpiresAt),
    result: {
      status: "accepted",
      entryId,
      mutationId,
      revision: entry.revision,
      cursor: entry.updatedSeq,
    },
    promoteWholeId: promoteWhole ? blobId : null,
    releasedBlobId: current && current.blobId !== blobId ? current.blobId : null,
  };
}

export type DeletedEntryPurgeDecision =
  | { kind: "not_found" }
  | { kind: "not_deleted" }
  | { kind: "stale_revision"; expectedRevision: number }
  | { kind: "no_history" }
  | { kind: "accepted" };

export function decideDeletedEntryPurge(input: {
  current: { revision: number; deleted: boolean } | null;
  receivedRevision: number;
  hasRestorableHistory: boolean;
}): DeletedEntryPurgeDecision {
  if (!input.current) {
    return { kind: "not_found" };
  }
  if (!input.current.deleted) {
    return { kind: "not_deleted" };
  }
  if (input.current.revision !== input.receivedRevision) {
    return {
      kind: "stale_revision",
      expectedRevision: input.current.revision,
    };
  }
  if (!input.hasRestorableHistory) {
    return { kind: "no_history" };
  }
  return { kind: "accepted" };
}
