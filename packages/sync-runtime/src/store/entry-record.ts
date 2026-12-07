import type {
  CachedSyncBlobRow,
  PendingMutationBlockedReason,
  SyncBlobRole,
} from "./records";

export type PendingMutationStatus = "pending" | "blocked";
export type PendingMutationOp = "upsert" | "delete";

/**
 * Denormalized per-entry persistence record stored by the sync store
 * adapters (Dexie in the Obsidian plugin, SQLite in the CLI). Rust owns its
 * layout and every transition. See `crates/sync-runtime/src/store`.
 */
export interface EntryRecord {
  entryId: string;

  remoteKnown: boolean;
  remotePath: string | null;
  remoteRevision: number;
  remoteBlobId: string | null;
  remoteHash: string | null;
  remoteDeleted: boolean;
  remoteUpdatedAt: number;

  basePath: string | null;
  baseRevision: number;
  baseBlobId: string | null;
  baseHash: string | null;
  baseDeleted: boolean;

  localKnown: boolean;
  localPath: string | null;
  localBlobId: string | null;
  localHash: string | null;
  localDeleted: boolean;
  localUpdatedAt: number;
  localMtime: number | null;
  localSize: number | null;

  dirty: boolean;
  pendingMutationId: string | null;
  pendingOp: PendingMutationOp | null;
  pendingStatus: PendingMutationStatus | null;
  pendingBlockedReason: PendingMutationBlockedReason | null;
  pendingBlockedEncryptedSizeBytes: number | null;
  pendingBlockedMaxFileSizeBytes: number | null;
  pendingBaseRevision: number | null;
  pendingBaseBlobId: string | null;
  pendingBaseHash: string | null;
  pendingBlobId: string | null;
  pendingHash: string | null;
  pendingEncryptedMetadata: string | null;
  pendingCreatedAt: number | null;

  /**
   * Unique lookup keys for the currently visible (non-deleted) paths.
   * Rust omits them when absent so IndexedDB unique indexes skip the record.
   * SQL adapters map `undefined` to NULL.
   */
  remotePathKey?: string | null;
  localPathKey?: string | null;
}

export interface BlobRecord extends CachedSyncBlobRow {
  role: SyncBlobRole;
  refEntryId: string | null;
}

const NO_PENDING_MUTATION = {
  dirty: false,
  pendingMutationId: null,
  pendingOp: null,
  pendingStatus: null,
  pendingBlockedReason: null,
  pendingBlockedEncryptedSizeBytes: null,
  pendingBlockedMaxFileSizeBytes: null,
  pendingBaseRevision: null,
  pendingBaseBlobId: null,
  pendingBaseHash: null,
  pendingBlobId: null,
  pendingHash: null,
  pendingEncryptedMetadata: null,
  pendingCreatedAt: null,
};

export function createEmptyEntryRecord(entryId: string): EntryRecord {
  return {
    entryId,
    remoteKnown: false,
    remotePath: null,
    remoteRevision: 0,
    remoteBlobId: null,
    remoteHash: null,
    remoteDeleted: true,
    remoteUpdatedAt: 0,
    basePath: null,
    baseRevision: 0,
    baseBlobId: null,
    baseHash: null,
    baseDeleted: true,
    localKnown: false,
    localPath: null,
    localBlobId: null,
    localHash: null,
    localDeleted: true,
    localUpdatedAt: 0,
    localMtime: null,
    localSize: null,
    ...NO_PENDING_MUTATION,
  };
}

export function toBlobRecord(blob: CachedSyncBlobRow): BlobRecord {
  return {
    blobId: blob.blobId,
    hash: blob.hash,
    encryptedBytes: new Uint8Array(blob.encryptedBytes),
    role: blob.role ?? "base",
    refEntryId: blob.refEntryId ?? null,
    cachedAt: blob.cachedAt,
  };
}

export function toCachedBlobRow(row: BlobRecord): CachedSyncBlobRow {
  return {
    blobId: row.blobId,
    hash: row.hash,
    encryptedBytes: new Uint8Array(row.encryptedBytes),
    cachedAt: row.cachedAt,
  };
}
