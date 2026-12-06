export interface SyncedEntryMetadata {
  path: string;
  hash: string | null;
}

export type MutationOp = "upsert" | "delete";

export interface LocalFileStat {
  mtime: number;
  size: number;
}

interface Entry {
  entryId: string;
  path: string | null;
  blobId: string | null;
  hash: string | null;
  deleted: boolean;
  updatedAt: number;
}

export interface RemoteEntry extends Entry {
  revision: number;
}

export interface LocalEntry extends Entry {
  localMtime: number | null;
  localSize: number | null;
}

export function canSkipHash(
  existing: LocalEntry | null,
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
