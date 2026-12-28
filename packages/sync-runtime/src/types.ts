export type SyncStopScope = "auto-sync" | "all-sessions";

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

export interface DeletedEntryRef {
  entryId: string;
  revision: number;
}

export interface SyncDeletedEntry extends DeletedEntryRef {
  path: string;
  deletedAt: number;
}

export interface SyncDeletedEntriesRestoreResult {
  restored: number;
  failures: DeletedEntryFailure[];
}

export interface DeletedEntryFailure {
  entryId: string;
  message: string;
}

export interface SyncDeletedEntriesPurgeResult {
  purged: number;
  failures: DeletedEntryFailure[];
}

// The generated Wasm declarations use operation-specific names.
export type RestorableEntry = DeletedEntryRef;
export type PurgeDeletedEntryPayload = DeletedEntryRef;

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
