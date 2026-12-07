export type PullMode = "bidirectional" | "read-only";

export interface PullConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  reason: "local_pending_mutation" | "remote_path_collision";
  originalPath: string;
  conflictPath: string | null;
}

export interface PullRollbackEvent {
  entryId: string;
  path: string | null;
  localRevision: number;
  remoteRevision: number;
}

export interface EntryStatePageCursor {
  updatedSeq: number;
  entryId: string;
}

export interface RemoteEntryState {
  entryId: string;
  revision: number;
  blobId: string | null;
  /** Encrypted envelope size; absent on older servers. */
  blobSize?: number | null;
  encryptedMetadata: string;
  deleted: boolean;
  updatedSeq: number;
  updatedAt: number;
}

export interface ListEntryStatesResponse {
  targetCursor: number;
  totalEntries: number;
  hasMore: boolean;
  nextAfter: EntryStatePageCursor | null;
  entries: RemoteEntryState[];
}

export interface ListEntryStatesRequest {
  sinceCursor: number;
  targetCursor: number | null;
  after: EntryStatePageCursor | null;
  limit: number;
  /** Optional targeted recovery; older servers may return an unfiltered page. */
  entryIds?: string[];
}
