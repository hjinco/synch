import type { EntryVersionCaptureReason } from "./types";

export type CurrentEntry = {
  entryId: string;
  revision: number;
  blobId: string | null;
  encryptedMetadata: string;
  deleted: boolean;
  updatedSeq: number;
  lastMutationId: string | null;
};

export type MutationHead = Pick<
  CurrentEntry,
  "entryId" | "revision" | "updatedSeq" | "lastMutationId"
>;

export function revisionConflict(current: Pick<CurrentEntry, "revision"> | null, received: number) {
  const expected = current?.revision ?? 0;
  if (expected === received) return null;
  return {
    status: "rejected",
    code: "stale_revision",
    expectedBaseRevision: expected,
    receivedBaseRevision: received,
    message: `expected base revision ${expected} but received ${received}`,
  } as const;
}

export type EntryVersionCapture = {
  entryId: string;
  sourceRevision: number;
  opType: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
  reason: EntryVersionCaptureReason;
  bucketStartMs: number | null;
  createdAt: number;
  expiresAt: number;
  createdByUserId: string;
  createdByLocalVaultId: string;
};
export type EntryVersionRecord = EntryVersionCapture & { versionId: string };

export type CommittedEntry = {
  entryId: string;
  revision: number;
  blobId: string | null;
  encryptedMetadata: string;
  deleted: boolean;
  updatedSeq: number;
  updatedAt: number;
  updatedByUserId: string;
  updatedByLocalVaultId: string;
  lastMutationId: string | null;
};
