import type { LocalSyncEntryRow, RemoteSyncEntryRow } from "../../store/records";
import type { SyncVaultFile } from "../../vault/ports";

export type LocalFileStat = Pick<SyncVaultFile, "mtime" | "size">;

export function canSkipHash(
  existing: LocalSyncEntryRow | null,
  file: LocalFileStat,
): boolean {
  return (
    !!existing &&
    !existing.deleted &&
    !!existing.hash &&
    existing.localMtime === file.mtime &&
    existing.localSize === file.size
  );
}

/** Reuse the same row when neither the content nor its cached stat changed. */
export function localStateForMatchingHash(
  existing: LocalSyncEntryRow | null, hash: string, stat: LocalFileStat | null,
): LocalSyncEntryRow | null {
  if (!existing || existing.deleted || existing.hash !== hash) return null;
  if (!stat || (existing.localMtime === stat.mtime && existing.localSize === stat.size)) return existing;
  return { ...existing, localMtime: stat.mtime, localSize: stat.size };
}

/** A local-only file can be discarded without queuing a remote deletion. */
export function planServerBackedDelete(base: RemoteSyncEntryRow | null, path: string, now: () => number) {
  if (!base || base.revision === 0) return null;

  const local: LocalSyncEntryRow = {
    entryId: base.entryId,
    path: null,
    blobId: null,
    hash: null,
    deleted: true,
    updatedAt: now(),
    localMtime: null,
    localSize: null,
  };
  return { local, mutation: { entryId: base.entryId, base, path, hash: null } };
}
