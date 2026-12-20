import type { CommittedEntry, CurrentEntry, EntryVersionCapture } from "./revision";

export type MutationOrigin = "edit" | "restore" | "conversion";

const AUTO_ENTRY_VERSION_BUCKET_MS = 5 * 60 * 1000;

export function historyExpiry(now: number, retentionDays: number) {
  return now + retentionDays * 24 * 60 * 60 * 1000;
}

function selectSnapshot(
  current: CurrentEntry | null,
  next: CommittedEntry,
  origin: MutationOrigin,
) {
  if (!current) return null;
  if (next.deleted)
    return { image: current, reason: "before_delete", bucketStartMs: null } as const;
  if (origin === "conversion")
    return { image: current, reason: "before_v3", bucketStartMs: null } as const;
  if (origin === "restore")
    return { image: current, reason: "before_restore", bucketStartMs: null } as const;
  return {
    image: next,
    reason: "auto",
    bucketStartMs:
      Math.floor(next.updatedAt / AUTO_ENTRY_VERSION_BUCKET_MS) * AUTO_ENTRY_VERSION_BUCKET_MS,
  } as const;
}

export function captureEntryHistory(
  current: CurrentEntry | null,
  next: CommittedEntry,
  origin: MutationOrigin,
  expiresAt: number,
): EntryVersionCapture | null {
  const snapshot = selectSnapshot(current, next, origin);
  if (!snapshot) return null;
  const { image, reason, bucketStartMs } = snapshot;
  return {
    entryId: next.entryId,
    sourceRevision: image.revision,
    opType: image.deleted ? "delete" : "upsert",
    blobId: image.blobId,
    encryptedMetadata: image.encryptedMetadata,
    reason,
    bucketStartMs,
    createdAt: next.updatedAt,
    expiresAt,
    createdByUserId: next.updatedByUserId,
    createdByLocalVaultId: next.updatedByLocalVaultId,
  };
}
