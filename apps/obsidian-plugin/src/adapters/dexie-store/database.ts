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

const entriesV4 = "&entryId,&remotePathKey,&localPathKey,pendingStatus,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId]";

// A sparse index keeps each incremental pull independent of vault size.
type IndexedEntry = EntryRecord & { installingId?: string };

function installing(row: EntryRecord): boolean {
  return row.remoteKnown && row.remoteV3 != null && row.remoteRevision > row.baseRevision;
}

export function indexEntry(row: IndexedEntry): IndexedEntry {
  if (installing(row)) row.installingId = row.entryId;
  else delete row.installingId;
  return row;
}

export class SyncDexieDatabase extends Dexie {
  uploadParts!: Table<{ entryId: string; mutation: string; part: string; value: string }, [string, string, string]>;
  planObjects!: Table<ScratchRow, [string, string]>;
  metadata!: Table<MetadataRecord, string>;
  entries!: Table<EntryRecord, string>;
  // Keep the original IndexedDB name for existing download and merge recovery records.
  textMerges!: Table<PullWriteIntent, string>;
  deferredFiles!: Table<DeferredSyncFile, string>;
  blobs!: Table<BlobRecord, string>;

  constructor(name: string) {
    super(name);
    // A PUT may start as soon as its cursor transaction completes. Request
    // a disk flush for journal writes, leaving ordinary entry and scratch
    // transactions on the host default.
    this.use({
      stack: "dbcore",
      name: "upload-journal",
      create: core => ({
        ...core,
        transaction(stores, mode, options) {
          const cursor = mode === "readwrite" && stores.includes("uploadParts") && !stores.includes("metadata");
          return core.transaction(stores, mode, cursor ? { ...options, durability: "strict" } : options);
        },
      }),
    });
    this.version(1).stores({
      metadata: "&id",
      entries: V1_ENTRIES_SCHEMA,
      blobs: "&blobId,hash,role,refEntryId,cachedAt",
    });
    this.version(2).stores({ deferredFiles: "&entryId" });
    this.version(3).stores({ textMerges: "&entryId" });
    this.version(4).stores({
      entries: entriesV4,
      blobs: "&blobId",
    });
    // Optional v3 entry fields need no eager rewrite of existing records.
    this.version(5).stores({ planObjects: "[plan+id],[plan+fingerprint],expiresAt" });
    this.version(6).stores({ uploadParts: "[entryId+mutation+part]" });
    this.version(7).stores({ entries: entriesV4 + ",installingId" }).upgrade(async tx => {
      await tx.table<IndexedEntry>("entries").filter(installing).modify(row => { indexEntry(row); });
    });
  }
}

export function syncStoreDbName(localVaultId: string): string {
  return `synch:sync-store:${DB_NAMESPACE_VERSION}:${localVaultId}`;
}
