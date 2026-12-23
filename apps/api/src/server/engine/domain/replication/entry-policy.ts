import { captureEntryHistory, type MutationOrigin } from "./history-policy";
import type { CurrentEntry, EntryVersionCapture, CommittedEntry } from "./revision";
import type { CommitMutationAcceptedBatchResult, EntryAuthor, Mutation } from "./types";

export type PlannedEntryChange = {
  status: "apply";
  entry: CommittedEntry;
  history: EntryVersionCapture | null;
  result: CommitMutationAcceptedBatchResult;
  promoteWholeId: string | null;
  releasedBlobId: string | null;
};

type EntryChangeInput = {
  mutation: Mutation;
  current: CurrentEntry | null;
  cursor: number;
  author: EntryAuthor;
  now: number;
  versionExpiresAt: number;
  origin: MutationOrigin;
};

/** Revision, cursor and history rules after authorization. */
export function planEntryChange(
  input: EntryChangeInput,
  { replay, promoteWhole }: { replay: "entry" | "receipt"; promoteWhole: boolean },
): PlannedEntryChange {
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
