import { canonicalId } from "../identity";

export type V3Kind = "manifest" | "page" | "block";
export type PhysicalObject = { kind: V3Kind; generation: string };

export type BlobState = "staged" | "live" | "pending_delete" | "deleting";

export const STAGED_BLOB_STALE_MS = 60 * 60 * 1000;

export type BlobReferenceFacts = {
  hasCurrentReference: boolean;
  hasRetainedHistory: boolean;
};

export type BlobRow = {
  kind: "whole" | V3Kind;
  ownerEntryId: string | null;
  storageGeneration: string | null;
  ioUntil: number | null;
  blobId: string;
  state: BlobState;
  sizeBytes: number;
  createdAt: number;
  lastUploadedAt: number;
  deleteAfter: number | null;
};

const staleBlobPrefix = "staged blob ";

export function staleStagedBlobReason(blobId: string) {
  return `${staleBlobPrefix}${blobId} remained staged for at least one hour`;
}

export function isStaleStagedBlobReason(reason: string) {
  return reason.startsWith(staleBlobPrefix);
}

export function staleStagedBlobId(reason: string) {
  if (!isStaleStagedBlobReason(reason)) return null;
  const id = reason.slice(staleBlobPrefix.length).split(" ", 1)[0];
  return canonicalId(id) ? id : null;
}

// A whole blob can be retiring while an exact historical revision still
// authorizes restore. V3 roots stay live while any reference protects them.
export function usableRoot(row: BlobRow | null, entryId: string) {
  if (!row || row.ioUntil !== null) return false;
  if (row.kind === "whole") return row.state === "live" || row.state === "pending_delete";
  return (
    (row.kind === "block" || row.kind === "manifest") &&
    row.state === "live" &&
    row.ownerEntryId === entryId
  );
}
