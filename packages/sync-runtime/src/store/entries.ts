export interface SyncedEntryMetadata {
  path: string;
  hash: string | null;
}

export type MutationOp = "upsert" | "delete";

export interface ContentRef {
  rootKind: "whole" | "block" | "manifest";
  rootId: string;
}

/** A v3 revision keeps the digest in the row's hash field. A missing v3
 * field preserves the legacy blobId interpretation. A v3 delete still
 * has a metadata key version and a null contentRef. */
export interface RevisionInfo {
  metadataKeyVersion: number;
  contentRef: ContentRef | null;
  contentKeyVersion: number | null;
  length: number | null;
}

interface Entry {
  v3?: RevisionInfo;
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
