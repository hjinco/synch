export type SyncStopScope = "auto-sync" | "all-sessions";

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
  contentRef?: { rootId: string; rootKind: "whole" | "block" | "manifest" };
  rootCipherBytes?: number;
  blobId: string | null;
  encryptedMetadata: string;
  reason: "auto" | "before_delete" | "before_restore" | "manual";
  capturedAt: number;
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
