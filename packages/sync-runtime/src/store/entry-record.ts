import type { RevisionInfo } from "./entries";
import type {
  CachedSyncBlobRow,
  PendingMutationBlockedReason,
  PendingMutationRow,
  SyncBlobRole,
} from "./records";

export type PendingMutationStatus = NonNullable<PendingMutationRow["status"]>;
export type PendingMutationOp = PendingMutationRow["op"];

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
  remoteV3?: RevisionInfo;
  remoteBlobId: string | null;
  remoteHash: string | null;
  remoteDeleted: boolean;
  remoteUpdatedAt: number;

  basePath: string | null;
  baseRevision: number;
  baseV3?: RevisionInfo;
  baseBlobId: string | null;
  baseHash: string | null;
  baseDeleted: boolean;

  localKnown: boolean;
  localPath: string | null;
  localV3?: RevisionInfo;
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
  pendingBaseV3?: RevisionInfo;
  pendingBaseBlobId: string | null;
  pendingBaseHash: string | null;
  pendingV3?: RevisionInfo;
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

export { createEmptyEntryRecord } from "../wasm/bindings.js";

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
