import { sameBytes } from "../digest";
import { confirmObject, releaseRootPin, releaseUnconfirmedWrite } from "../blobs/v3-objects";
import type { PendingWrite } from "../ports/v3-object-store";
import type { WriteOutcome } from "./ciphertext";
import type { TransferStores } from "./session";

const FIRST_CHECK_MS = 30_000;
const MAX_RETRY_MS = 15 * 60_000;

export function pinWrite(stores: TransferStores, input: Omit<PendingWrite, "ioUntil">) {
  const write = { ...input, ioUntil: input.startedAt + FIRST_CHECK_MS };
  if (!stores.objects.pinWrite(write)) throw new Error("Write reservation changed");
  stores.maintenance.enqueueEarlier("blob_io", write.ioUntil, write.startedAt);
  return write;
}

// Keep the original start time across restarts. Double the interval up to
// the cap without maintaining a retry counter for every object.
export function postpone(stores: TransferStores, write: PendingWrite, now: number) {
  const age = Math.max(FIRST_CHECK_MS, now - write.startedAt);
  const next = now + Math.min(MAX_RETRY_MS, age);
  return stores.objects.deferWrite(write, next) ? next : null;
}

export type DigestRollback = "discard" | "retain" | "reset";

/** Apply storage evidence only to the exact reservation we inspected.
 * Re-read ownership after I/O, even when a parent or session has been GC'd. */
export function settleWrite(
  stores: TransferStores,
  write: PendingWrite,
  outcome: WriteOutcome | "checksum_mismatch",
  now: number,
  authorize?: () => void,
  onBadDigest: DigestRollback = "retain",
) {
  const { blobId, generation, rootGeneration, ioUntil } = write;
  const { objects, uploads } = stores;
  const row = objects.read(blobId);
  if (
    !row ||
    row.state !== "staged" ||
    row.storageGeneration !== generation ||
    row.ioUntil !== ioUntil ||
    row.stagedRootGeneration !== rootGeneration ||
    row.kind !== write.kind ||
    row.sizeBytes !== write.sizeBytes ||
    !row.cipherSha256 ||
    !sameBytes(row.cipherSha256, write.checksum)
  )
    return "stale";
  if (outcome === "unknown") {
    postpone(stores, write, now);
    return "pending";
  }
  const upload = uploads.writerForObject(blobId, generation, rootGeneration);
  if (
    !upload ||
    upload.phase !== "open" ||
    upload.expiresAt <= now ||
    upload.entryId !== row.ownerEntryId
  ) {
    releaseUnconfirmedWrite(stores, blobId, generation, ioUntil, now);
    return "abandoned";
  }
  if (outcome === "checksum_mismatch") {
    // R2 never stored the object. Undo only what this attempt reserved.
    // Direct HTTP keeps its open transfer. Members may retry with a
    // corrected checksum if it was first supplied by this failed PUT.
    if (onBadDigest === "discard") {
      objects.discardRejectedBlock(upload.transferId, write);
      stores.state.adjustStorageUsedBytes(-write.sizeBytes);
    } else {
      objects.clearWrite(blobId, generation, ioUntil, onBadDigest === "reset");
    }
    return "checksum_mismatch";
  }
  if (outcome === "mismatch") {
    objects.clearWrite(blobId, generation, ioUntil);
    releaseRootPin(stores, upload.transferId, now, "upload");
    return "mismatch";
  }
  if (outcome === "absent") {
    // Keep the pinned checksum and the original reservation for retry.
    objects.clearWrite(blobId, generation, ioUntil);
    return "absent";
  }
  if (outcome !== "stored" || stores.state.readSyncPause()) {
    postpone(stores, write, now);
    return "pending";
  }
  authorize?.();
  confirmObject(stores, { ...write, transferId: upload.transferId }, now, { row, upload });
  return "stored";
}
