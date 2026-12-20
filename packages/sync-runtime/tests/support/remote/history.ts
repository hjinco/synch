import type {
  DeletedEntryPageCursor,
  EntryVersion,
  EntryVersionPageCursor,
} from "@synch/sync-runtime";

export interface RestoreEntryVersionPayload {
  entryId: string;
  versionId: string;
  baseRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
}

export interface EntryVersionsResponse {
  entryId: string;
  versions: EntryVersion[];
  hasMore: boolean;
  nextBefore: EntryVersionPageCursor | null;
}

export interface DeletedEntry {
  entryId: string;
  revision: number;
  encryptedMetadata: string;
  deletedAt: number;
}

export interface DeletedEntriesResponse {
  entries: DeletedEntry[];
  hasMore: boolean;
  nextBefore: DeletedEntryPageCursor | null;
}

export interface EntryVersionRestoredResponse {
  entryId: string;
  restoredFromVersionId: string;
  restoredFromRevision: number;
  cursor: number;
  revision: number;
}

export type RestoreEntryVersionBatchResult =
  | ({
      status: "accepted";
    } & EntryVersionRestoredResponse)
  | {
      status: "rejected";
      entryId: string;
      versionId: string;
      code: string;
      message: string;
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    };

export interface EntryVersionsRestoredResponse {
  cursor: number;
  results: RestoreEntryVersionBatchResult[];
}

export type PurgeDeletedEntryBatchResult =
  | {
      status: "accepted";
      entryId: string;
    }
  | {
      status: "rejected";
      entryId: string;
      code: string;
      message: string;
      expectedRevision?: number;
    };

export interface DeletedEntriesPurgedResponse {
  results: PurgeDeletedEntryBatchResult[];
}
