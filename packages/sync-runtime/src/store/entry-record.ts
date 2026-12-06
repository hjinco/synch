import type {
  CachedSyncBlobRow,
  LocalSyncEntryRow,
  PendingMutationBlockedReason,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncBlobRole,
  SyncEntryRow,
  SyncEntryStateRow,
} from "./records";

export type PendingMutationStatus = "pending" | "blocked";
export type PendingMutationOp = "upsert" | "delete";

/**
 * Denormalized per-entry persistence record shared by the sync store
 * adapters (Dexie in the Obsidian plugin, SQLite in the CLI). Keeping the
 * record shape and its state-transition helpers here ensures every adapter
 * applies identical base/pending-mutation semantics.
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
   * `normalizeEntryRecord` sets them to `undefined` when absent so IndexedDB
   * unique indexes skip the record; SQL adapters map `undefined` to NULL.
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

export function normalizeEntryRecord(entry: EntryRecord): EntryRecord {
  return {
    ...entry,
    remotePathKey:
      entry.remoteKnown && entry.remotePath && !entry.remoteDeleted
        ? entry.remotePath
        : undefined,
    localPathKey:
      entry.localKnown && entry.localPath && !entry.localDeleted
        ? entry.localPath
        : undefined,
  };
}

export function copyRemoteToBase(entry: EntryRecord): void {
  entry.basePath = entry.remotePath;
  entry.baseRevision = entry.remoteRevision;
  entry.baseBlobId = entry.remoteBlobId;
  entry.baseHash = entry.remoteHash;
  entry.baseDeleted = entry.remoteDeleted;
}

export function toRemoteEntryRow(row: EntryRecord): RemoteSyncEntryRow {
  return {
    entryId: row.entryId,
    path: row.remotePath,
    revision: row.remoteRevision,
    blobId: row.remoteBlobId,
    hash: row.remoteHash,
    deleted: row.remoteDeleted,
    updatedAt: row.remoteUpdatedAt,
  };
}

export function toLocalEntryRow(row: EntryRecord): LocalSyncEntryRow {
  return {
    entryId: row.entryId,
    path: row.localPath,
    blobId: row.localBlobId,
    hash: row.localHash,
    deleted: row.localDeleted,
    updatedAt: row.localUpdatedAt,
    localMtime: row.localMtime,
    localSize: row.localSize,
  };
}

export function toCombinedEntryRow(row: EntryRecord): SyncEntryRow | null {
  if (!row.remoteKnown && !row.localKnown) {
    return null;
  }

  return {
    entryId: row.entryId,
    path: row.localKnown ? row.localPath : row.remotePath,
    revision: row.remoteKnown ? row.remoteRevision : 0,
    blobId: row.localKnown ? row.localBlobId : row.remoteBlobId,
    hash: row.localKnown ? row.localHash : row.remoteHash,
    deleted: row.localKnown ? row.localDeleted : row.remoteDeleted,
    updatedAt: row.localKnown ? row.localUpdatedAt : row.remoteUpdatedAt,
    localMtime: row.localKnown ? row.localMtime : null,
    localSize: row.localKnown ? row.localSize : null,
  };
}

export function toEntryStateRow(row: EntryRecord): SyncEntryStateRow {
  return {
    entryId: row.entryId,
    remote: row.remoteKnown ? toRemoteEntryRow(row) : null,
    base: {
      entryId: row.entryId,
      path: row.basePath,
      revision: row.baseRevision,
      blobId: row.baseBlobId,
      hash: row.baseHash,
      deleted: row.baseDeleted,
    },
    local: row.localKnown ? toLocalEntryRow(row) : null,
    dirty: toPendingMutationRow(row),
  };
}

export function toPendingMutationRow(row: EntryRecord): PendingMutationRow | null {
  if (
    !row.dirty ||
    !row.pendingMutationId ||
    !row.pendingOp ||
    !row.pendingStatus ||
    row.pendingBaseRevision === null ||
    row.pendingEncryptedMetadata === null ||
    row.pendingCreatedAt === null
  ) {
    return null;
  }

  const mutation: PendingMutationRow = {
    mutationId: row.pendingMutationId,
    entryId: row.entryId,
    op: row.pendingOp,
    baseRevision: row.pendingBaseRevision,
    blobId: row.pendingBlobId,
    hash: row.pendingHash,
    encryptedMetadata: row.pendingEncryptedMetadata,
    createdAt: row.pendingCreatedAt,
  };
  if (row.pendingBaseBlobId !== null) {
    mutation.baseBlobId = row.pendingBaseBlobId;
  }
  if (row.pendingBaseHash !== null) {
    mutation.baseHash = row.pendingBaseHash;
  }
  if (row.pendingStatus === "blocked") {
    mutation.status = row.pendingStatus;
    mutation.blockedReason = row.pendingBlockedReason;
    mutation.blockedEncryptedSizeBytes = row.pendingBlockedEncryptedSizeBytes ?? null;
    mutation.blockedMaxFileSizeBytes = row.pendingBlockedMaxFileSizeBytes ?? null;
  }
  return mutation;
}

export function normalizePendingMutation(
  mutation: PendingMutationRow,
): Required<PendingMutationRow> {
  const status = mutation.status ?? "pending";
  return {
    ...mutation,
    status,
    blockedReason:
      status === "blocked" ? (mutation.blockedReason ?? "file_too_large") : null,
    blockedEncryptedSizeBytes:
      status === "blocked" ? (mutation.blockedEncryptedSizeBytes ?? null) : null,
    blockedMaxFileSizeBytes:
      status === "blocked" ? (mutation.blockedMaxFileSizeBytes ?? null) : null,
    baseBlobId: mutation.baseBlobId ?? null,
    baseHash: mutation.baseHash ?? null,
  };
}

export function toDirtyEntryRecord(
  entry: EntryRecord,
  mutation: Required<PendingMutationRow>,
): EntryRecord {
  const updated: EntryRecord = {
    ...entry,
    ...pendingFields(mutation),
    baseRevision: mutation.baseRevision,
    baseBlobId: mutation.baseBlobId,
    baseHash: mutation.baseHash,
  };

  if (entry.remoteKnown) {
    updated.basePath = entry.remotePath;
    updated.baseDeleted = entry.remoteDeleted;
  }

  return updated;
}

function pendingFields(mutation: Required<PendingMutationRow>) {
  return {
    dirty: true,
    pendingMutationId: mutation.mutationId,
    pendingOp: mutation.op,
    pendingStatus: mutation.status,
    pendingBlockedReason: mutation.blockedReason,
    pendingBlockedEncryptedSizeBytes: mutation.blockedEncryptedSizeBytes,
    pendingBlockedMaxFileSizeBytes: mutation.blockedMaxFileSizeBytes,
    pendingBaseRevision: mutation.baseRevision,
    pendingBaseBlobId: mutation.baseBlobId,
    pendingBaseHash: mutation.baseHash,
    pendingBlobId: mutation.blobId,
    pendingHash: mutation.hash,
    pendingEncryptedMetadata: mutation.encryptedMetadata,
    pendingCreatedAt: mutation.createdAt,
  };
}

export function clearPendingMutation(entry: EntryRecord): EntryRecord {
  return { ...entry, ...NO_PENDING_MUTATION };
}

export function hasPendingMutationRecord(row: EntryRecord): boolean {
  return toPendingMutationRow(row) !== null;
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

export function sortEntryRows<T extends { updatedAt: number; entryId: string }>(
  rows: T[],
): T[] {
  return [...rows].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) {
      return left.updatedAt - right.updatedAt;
    }
    return left.entryId.localeCompare(right.entryId);
  });
}

export function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

// Compare the same persisted fields used to prepare the write. A local edit
// can change even when its mutation ID or the remote revision stays the same.
export function matchesEntrySnapshot(current: SyncEntryStateRow | null, expected: SyncEntryStateRow | null): boolean {
  if (!current || !expected) return current === expected;
  return current.entryId === expected.entryId && sameFields(current.remote, expected.remote)
    && sameFields(current.base, expected.base) && sameFields(current.local, expected.local)
    && sameFields(current.dirty, expected.dirty);
}

function sameFields<T extends object>(a: T | null, b: T | null): boolean {
  if (!a || !b) return a === b;
  for (const key in a) if (a[key] !== b[key]) return false;
  for (const key in b) if (a[key] !== b[key]) return false;
  return true;
}

export function toEntryRecord({ entryId, remote, base, local, dirty }: SyncEntryStateRow): EntryRecord {
  const entry: EntryRecord = {
    ...NO_PENDING_MUTATION, entryId,
    basePath: base.path, baseRevision: base.revision, baseBlobId: base.blobId,
    baseHash: base.hash, baseDeleted: base.deleted,
    remoteKnown: !!remote, remotePath: remote?.path ?? null, remoteRevision: remote?.revision ?? 0,
    remoteBlobId: remote?.blobId ?? null, remoteHash: remote?.hash ?? null,
    remoteDeleted: remote?.deleted ?? true, remoteUpdatedAt: remote?.updatedAt ?? 0,
    localKnown: !!local, localPath: local?.path ?? null, localBlobId: local?.blobId ?? null,
    localHash: local?.hash ?? null, localDeleted: local?.deleted ?? true, localUpdatedAt: local?.updatedAt ?? 0,
    localMtime: local?.localMtime ?? null, localSize: local?.localSize ?? null,
  };
  return dirty ? { ...entry, ...pendingFields(normalizePendingMutation(dirty)) } : entry;
}
