// Import the Dexie ESM build directly. The package root uses a global singleton
// wrapper that can throw when another Obsidian plugin has loaded a different
// Dexie version in the same app window.
import Dexie, { type Table } from "dexie/dist/dexie.mjs";

import type { DeferredSyncFile, PullWriteIntent } from "@synch/sync-runtime/store";
import type { ScratchRow } from "./plan-index";
import type { BlobRecord, EntryRecord, MetadataRecord } from "./records";

const DB_NAMESPACE_VERSION = "v1";
const V1_ENTRIES_SCHEMA =
  "&entryId,&remotePathKey,&localPathKey,dirty,pendingStatus,pendingMutationId,[dirty+pendingCreatedAt+entryId],[pendingStatus+pendingCreatedAt+entryId]";

export const METADATA_ID = "sync";
export const MIN_PENDING_CREATED_AT = 0;

export class SyncDexieDatabase extends Dexie {
  planObjects!: Table<ScratchRow, [string, string]>;
  metadata!: Table<MetadataRecord, string>;
  entries!: Table<EntryRecord, string>;
  // Keep the original IndexedDB name for existing download and merge recovery records.
  textMerges!: Table<PullWriteIntent, string>;
  deferredFiles!: Table<DeferredSyncFile, string>;
  blobs!: Table<BlobRecord, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      metadata: "&id",
      entries: V1_ENTRIES_SCHEMA,
      blobs: "&blobId,hash,role,refEntryId,cachedAt",
    });
    this.version(2).stores({ deferredFiles: "&entryId" });
    this.version(3).stores({ textMerges: "&entryId" });
    this.version(4).stores({
      entries: "&entryId,&remotePathKey,&localPathKey,pendingStatus,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId]",
      blobs: "&blobId",
    });
    // Optional v3 entry fields need no eager rewrite of existing records.
    this.version(5).stores({ planObjects: "[plan+id],[plan+fingerprint],expiresAt" });
  }
}

export function syncStoreDbName(localVaultId: string): string {
  return `synch:sync-store:${DB_NAMESPACE_VERSION}:${localVaultId}`;
}
