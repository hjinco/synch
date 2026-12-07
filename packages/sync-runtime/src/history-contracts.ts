export interface RestoreEntryVersionPayload {
  entryId: string;
  versionId: string;
  baseRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
}

export interface PurgeDeletedEntryPayload {
  entryId: string;
  revision: number;
}

export interface EntryVersionPageCursor {
  capturedAt: number;
  versionId: string;
}

export interface DeletedEntryPageCursor {
  deletedAt: number;
  entryId: string;
}

export interface EntryVersion {
  versionId: string;
  sourceRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
  reason: "auto" | "before_delete" | "before_restore" | "manual";
  capturedAt: number;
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

export interface SyncEntryVersionsPage {
  path: string;
  dirty: boolean;
  versions: EntryVersion[];
  hasMore: boolean;
  nextBefore: EntryVersionPageCursor | null;
}

export interface SyncDeletedEntriesPage {
  entries: SyncDeletedEntry[];
  hasMore: boolean;
  nextBefore: DeletedEntryPageCursor | null;
}

export interface SyncDeletedEntry {
  entryId: string;
  path: string;
  revision: number;
  deletedAt: number;
}

export interface SyncDeletedEntriesRestoreResult {
  restored: number;
  failures: SyncDeletedEntryRestoreFailure[];
}

export interface SyncDeletedEntryRestoreFailure {
  entryId: string;
  message: string;
}

export interface SyncDeletedEntriesPurgeResult {
  purged: number;
  failures: SyncDeletedEntryPurgeFailure[];
}

export interface SyncDeletedEntryPurgeFailure {
  entryId: string;
  message: string;
}

export type RestorableEntry = {
  entryId: string;
  revision: number;
};

export type SyncEntryVersionPreview =
  | {
      status: "text";
      path: string;
      reason: EntryVersion["reason"];
      capturedAt: number;
      text: string;
    }
  | {
      status: "image";
      path: string;
      reason: EntryVersion["reason"];
      capturedAt: number;
      mimeType: string;
      bytes: Uint8Array;
    }
  | {
      status: "unavailable";
      path: string;
      reason: EntryVersion["reason"] | null;
      capturedAt: number | null;
      message: string;
    };
