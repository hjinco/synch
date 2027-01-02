// Import the Dexie ESM build directly. The package root uses a global singleton
// wrapper that can throw when another Obsidian plugin has loaded a different
// Dexie version in the same app window.
import Dexie, { type Table, type Transaction } from "dexie/dist/dexie.mjs";

import type { DeferredSyncFile, PullWriteIntent } from "@synch/sync-runtime/store";
import type { PageKey, ScanPage } from "./scan-projection";
import type { ScratchRow } from "./plan-index";
import type { BlobRecord, EntryRecord, MetadataRecord } from "./records";

const DB_NAMESPACE_VERSION = "v1";
const V1_ENTRIES_SCHEMA =
  "&entryId,&remotePathKey,&localPathKey,dirty,pendingStatus,pendingMutationId,[dirty+pendingCreatedAt+entryId],[pendingStatus+pendingCreatedAt+entryId]";

export const METADATA_ID = "sync";
export const MIN_PENDING_CREATED_AT = 0;
export const LEGACY_PROGRESS_SNAPSHOT_VERSION = 1;
export const PROGRESS_SNAPSHOT_VERSION = 2;

const entriesV4 = "&entryId,&remotePathKey,&localPathKey,pendingStatus,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId]";
const entriesV8 = "&entryId,&remotePathKey,&localPathKey,pendingMutationId,[pendingStatus+pendingCreatedAt+entryId],installingId";

// A sparse index keeps each incremental pull independent of vault size.
type IndexedEntry = EntryRecord & { installingId?: string; legacyDelete?: number };

export const DELETE_PATH_INDEX = "[pendingStatus+pendingOp+basePath]";

function legacyDelete(row: EntryRecord): boolean {
  return row.pendingStatus === "pending" && row.pendingOp === "delete" && row.pendingV3 == null;
}

type LegacyEntryFields = {
  dirty?: boolean;
  pendingBaseRevision?: number | null;
  pendingBaseV3?: EntryRecord["baseV3"];
  pendingBaseBlobId?: string | null;
  pendingBaseHash?: string | null;
};

// RevisionInfo and its content reference can have different property orders.
function sameRevision(a: unknown, b: unknown, depth = 2): boolean {
  if (a === b) return true;
  if (!depth || !a || !b || typeof a !== "object" || typeof b !== "object" ||
      Array.isArray(a) || Array.isArray(b)) return false;
  const keys = Object.keys(a);
  const otherKeys = Object.keys(b);
  return keys.length === otherKeys.length && keys.every(key =>
    otherKeys.includes(key) && sameRevision(Reflect.get(a, key), Reflect.get(b, key), depth - 1));
}

// Released plugins wrote both copies from the same mutation. Only strip
// duplicates on the IndexedDB read copy, leaving the original intact on error.
export function readEntry(row: IndexedEntry & LegacyEntryFields): EntryRecord {
  if (!row) return row;
  delete row.legacyDelete;
  const hasLegacyBase = "pendingBaseRevision" in row || "pendingBaseV3" in row ||
    "pendingBaseBlobId" in row || "pendingBaseHash" in row;
  if (!hasLegacyBase && !("dirty" in row)) return row;
  const { dirty, pendingBaseRevision, pendingBaseV3, pendingBaseBlobId, pendingBaseHash, ...entry } = row;
  const pending = row.pendingStatus != null;
  if (dirty !== undefined && dirty !== pending) throw new Error("Invalid sync entry batch: inconsistent legacy pending status");
  if (!hasLegacyBase) return entry;
  const matches = pending
    ? pendingBaseRevision != null && pendingBaseRevision === row.baseRevision &&
      (pendingBaseBlobId ?? null) === row.baseBlobId && (pendingBaseHash ?? null) === row.baseHash &&
      sameRevision(pendingBaseV3, row.baseV3)
    : pendingBaseRevision == null && pendingBaseV3 === undefined && pendingBaseBlobId == null && pendingBaseHash == null;
  if (!matches) throw new Error("Invalid sync entry batch: inconsistent legacy edit base");
  return entry;
}

function installing(row: EntryRecord): boolean {
  return row.remoteKnown && row.remoteV3 != null && row.remoteRevision > row.baseRevision;
}

export function indexEntry(row: IndexedEntry): IndexedEntry {
  if (installing(row)) row.installingId = row.entryId;
  else delete row.installingId;
  if (legacyDelete(row)) row.legacyDelete = 1;
  else delete row.legacyDelete;
  return row;
}

// Enable pages only when creating or upgrading the schema. Removing the flat
// counters forces even pre-versioned plugins to rewrite metadata on startup.
async function enableScanPages(tx: Transaction): Promise<void> {
  const metadata = tx.table<MetadataRecord, string>("metadata");
  const { progressCompletedEntries, progressTotalEntries, ...saved } =
    await metadata.get(METADATA_ID) ?? { id: METADATA_ID, remoteVaultId: null, lastPulledCursor: 0 };
  // Snapshots predating atomic metadata updates need a recount on first use.
  const progress = saved.progressSnapshotVersion === LEGACY_PROGRESS_SNAPSHOT_VERSION &&
    progressCompletedEntries !== undefined && progressTotalEntries !== undefined
    ? { completedEntries: progressCompletedEntries, totalEntries: progressTotalEntries }
    : undefined;
  await metadata.put({ ...saved, progressSnapshotVersion: PROGRESS_SNAPSHOT_VERSION, progress });
}

function ordinaryUpload(row: EntryRecord, writes: Set<string>): boolean {
  if (row.pendingStatus !== "pending" || row.pendingOp !== "upsert" || "uploadCommitMutationId" in row) return false;
  // Only a queued v2 mutation is known to be unsent. Other v2 requests need their original identity.
  if (!row.pendingV3 && !("queuedV2MutationId" in row && row.queuedV2MutationId === row.pendingMutationId)) return false;
  if (writes.has(row.entryId) || "v3Displacement" in row || "v3ChainedMove" in row ||
      "v3MergeOutput" in row || "v3RestoreIntent" in row) return false;
  if (!row.remoteKnown) return row.baseRevision === 0;
  // Leave renames and unfinished remote installations with their recovery state.
  return row.remoteRevision === row.baseRevision && !row.remoteDeleted && row.remotePath === row.localPath;
}

async function discardUploads(tx: Transaction): Promise<void> {
  const writes = new Set(await tx.table<PullWriteIntent, string>("textMerges").toCollection().primaryKeys());
  let changed = false;
  await tx.table<EntryRecord>("entries").where("pendingMutationId").aboveOrEqual("")
    .modify((row, ctx: { value?: EntryRecord }) => {
      if (!ordinaryUpload(row, writes)) {
        // A local move or merge can also carry an obsolete transfer journal.
        if (!("v3UploadAttempt" in row)) return false;
        delete row.v3UploadAttempt;
        return;
      }
      changed = true;
      if (!row.remoteKnown) {
        delete ctx.value;
        return;
      }
      // Keep only the confirmed revision. The discarded edit's stat must never skip the first scan.
      ctx.value = {
        entryId: row.entryId,
        remoteKnown: true, remotePath: row.remotePath, remotePathKey: row.remotePathKey,
        remoteRevision: row.remoteRevision, remoteV3: row.remoteV3, remoteBlobId: row.remoteBlobId,
        remoteHash: row.remoteHash, remoteDeleted: false, remoteUpdatedAt: row.remoteUpdatedAt,
        basePath: row.basePath, baseRevision: row.baseRevision, baseV3: row.baseV3,
        baseBlobId: row.baseBlobId, baseHash: row.baseHash, baseDeleted: row.baseDeleted,
        localKnown: true, localPath: row.remotePath, localPathKey: row.remotePathKey,
        localV3: row.remoteV3, localBlobId: row.remoteBlobId, localHash: row.remoteHash,
        localDeleted: false, localUpdatedAt: row.remoteUpdatedAt, localSize: null, localMtime: null,
      };
    });
  if (changed) {
    await tx.table("scanPages").clear();
    await tx.table("metadata").update(METADATA_ID, {
      progress: undefined, progressCompletedEntries: undefined, progressTotalEntries: undefined,
    });
  }
}

export class SyncDexieDatabase extends Dexie {
  planObjects!: Table<ScratchRow, [string, string]>;
  metadata!: Table<MetadataRecord, string>;
  entries!: Table<EntryRecord, string>;
  scanPages!: Table<ScanPage, PageKey>;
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
      entries: entriesV4,
      blobs: "&blobId",
    });
    // Optional v3 entry fields need no eager rewrite of existing records.
    this.version(5).stores({ planObjects: "[plan+id],[plan+fingerprint],expiresAt" });
    this.version(6).stores({ uploadParts: "[entryId+mutation+part]" });
    this.version(7).stores({ entries: entriesV4 + ",installingId" }).upgrade(async tx => {
      await tx.table<IndexedEntry>("entries").filter(installing).modify(row => { indexEntry(row); });
    });
    // Pending status is already the leading column of the queue index.
    // Older Dexie clients restore the standalone index on open, even if
    // a running instance reopens after a version change without initializing.
    this.version(8).stores({
      entries: entriesV8,
      scanPages: "[last+after]",
    }).upgrade(enableScanPages);
    this.version(9).stores({}).upgrade(async tx => {
      // Before path checks, size was the only reason a mutation could be blocked.
      type LegacyEntry = Omit<EntryRecord, "pendingBlockedReason"> & {
        pendingBlockedReason?: string | null;
        pendingBlockedEncryptedSizeBytes?: number | null;
        pendingBlockedMaxFileSizeBytes?: number | null;
      };
      await tx.table<LegacyEntry>("entries")
        .where("[pendingStatus+pendingCreatedAt+entryId]")
        .between(["blocked"], ["blocked", []])
        .filter(row => row.pendingBlockedReason == null || row.pendingBlockedReason === "file_too_large")
        .modify(row => {
          row.pendingStatus = "pending";
          row.pendingBlockedReason = null;
          delete row.pendingBlockedEncryptedSizeBytes;
          delete row.pendingBlockedMaxFileSizeBytes;
        });
    });
    // IndexedDB maintains these sparse indexes even for writes by an
    // earlier plugin version. No new per-entry flags need backfilling.
    this.version(10).stores({ entries: entriesV8 + ",pendingOp,pendingHash,v3Displacement.slot" });
    // V2 paths can be encrypted and differ from basePath. Only those
    // deletions need a separate key, even when basePath is absent.
    this.version(11).stores({
      entries: entriesV8 + ",pendingHash,v3Displacement.slot,legacyDelete," + DELETE_PATH_INDEX,
    }).upgrade(async tx => {
      await tx.table<IndexedEntry>("entries")
        .where("[pendingStatus+pendingCreatedAt+entryId]")
        .between(["pending"], ["pending", []])
        .filter(legacyDelete)
        .modify({ legacyDelete: 1 });
    });
    this.version(12).stores({ uploadParts: null }).upgrade(discardUploads);
    this.on("populate", enableScanPages);
  }
}

export function syncStoreDbName(localVaultId: string): string {
  return `synch:sync-store:${DB_NAMESPACE_VERSION}:${localVaultId}`;
}
