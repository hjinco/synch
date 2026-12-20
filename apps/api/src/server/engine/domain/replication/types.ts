import type { ContentRef } from "./v3-mutation";

export type EntryVersionCaptureReason =
  | "auto"
  | "before_delete"
  | "before_restore"
  | "before_v3"
  | "manual";

export type EntryAuthor = { vaultId: string; userId: string; localVaultId: string };

export type Mutation = {
  mutationId: string;
  entryId: string;
  baseRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
};

export type PurgeInput = { entries: { entryId: string; revision: number }[] };
export type RestoreInput = Omit<Mutation, "mutationId"> & { versionId: string };
export type ListStates = {
  sinceCursor: number;
  targetCursor: number | null;
  after: EntryStatePageCursor | null;
  limit: number;
  entryIds?: string[];
};
export type ListVersions = {
  entryId: string;
  before: EntryVersionPageCursor | null;
  limit: number;
};
export type ListDeleted = { before: DeletedEntryPageCursor | null; limit: number };

export type CommitMutationAcceptedBatchResult = {
  status: "accepted";
  mutationId: string;
  cursor: number;
  entryId: string;
  revision: number;
};

export type CommitMutationRejectedBatchResult = {
  status: "rejected";
  mutationId: string;
  entryId: string;
  code:
    | "blob_not_found"
    | "blob_not_staged"
    | "stale_revision"
    | "commit_failed"
    | "duplicate_mutation_id"
    | "metadata_too_large";
  message: string;
  expectedBaseRevision?: number;
  receivedBaseRevision?: number;
};

export type CommitMutationBatchResult =
  | CommitMutationAcceptedBatchResult
  | CommitMutationRejectedBatchResult;

export type CommitResult = {
  broadcastCursor: number | null;
  cursor: number;
  results: CommitMutationBatchResult[];
};

export type EntryStatePageCursor = {
  updatedSeq: number;
  entryId: string;
};

type RevisionContent = {
  contentRef: ContentRef | null;
  rootCipherBytes: number | null;
};

export type EntryStates = {
  targetCursor: number;
  hasMore: boolean;
  nextAfter: EntryStatePageCursor | null;
  entries: Array<
    RevisionContent & {
      entryId: string;
      revision: number;
      blobId: string | null;
      blobSize: number | null;
      encryptedMetadata: string;
      deleted: boolean;
      updatedSeq: number;
      updatedAt: number;
    }
  >;
};

export type EntryVersionPageCursor = {
  capturedAt: number;
  versionId: string;
};

export type DeletedEntryPageCursor = {
  deletedAt: number;
  entryId: string;
};

export type EntryVersions = {
  entryId: string;
  versions: Array<
    RevisionContent & {
      versionId: string;
      sourceRevision: number;
      op: "upsert" | "delete";
      blobId: string | null;
      encryptedMetadata: string;
      reason: EntryVersionCaptureReason;
      capturedAt: number;
    }
  >;
  hasMore: boolean;
  nextBefore: EntryVersionPageCursor | null;
};

export type DeletedEntries = {
  entries: Array<{
    entryId: string;
    revision: number;
    encryptedMetadata: string;
    deletedAt: number;
  }>;
  hasMore: boolean;
  nextBefore: DeletedEntryPageCursor | null;
};

export type RestoreEntryVersionBatchResult =
  | {
      status: "accepted";
      entryId: string;
      restoredFromVersionId: string;
      restoredFromRevision: number;
      cursor: number;
      revision: number;
    }
  | {
      status: "rejected";
      entryId: string;
      versionId: string;
      code: string;
      message: string;
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    };

export type RestoreResult = {
  broadcastCursor: number | null;
  cursor: number;
  results: RestoreEntryVersionBatchResult[];
};

export type PurgeDeletedEntryBatchResult =
  | {
      status: "accepted";
      entryId: string;
    }
  | {
      status: "rejected";
      entryId: string;
      code: "not_found" | "not_deleted" | "stale_revision" | "no_history";
      message: string;
      expectedRevision?: number;
    };
