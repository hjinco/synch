import type { StorageStatusSnapshot } from "../vault-health/state";
import { checkStorageQuota, type QuotaRejection } from "./quota";
import { staleStagedBlobReason, type BlobState } from "./model";

export type ExistingBlobForStage = {
  state: BlobState;
  sizeBytes: number;
  lastUploadedAt: number;
};

export type BlobStageDecision =
  | { kind: "sync_paused"; reason: string }
  | { kind: "rejected"; code: "blob_already_live"; sizeBytes: number }
  | { kind: "rejected"; code: "blob_size_changed"; previousSizeBytes: number; sizeBytes: number }
  | QuotaRejection
  | { kind: "staged"; storageDeltaBytes: number };

export function decideV2BlobStage(input: {
  storage: StorageStatusSnapshot;
  blobId: string;
  sizeBytes: number;
  now: number;
  staleAfterMs: number;
  existing: ExistingBlobForStage | null;
  isPinned: boolean;
}): BlobStageDecision {
  if (
    // An unreferenced staged object is an unfinished upload, not evidence of
    // vault corruption. It can be retried without deleting any shared object.
    input.isPinned &&
    input.existing?.state === "staged" &&
    input.now - input.existing.lastUploadedAt >= input.staleAfterMs
  ) {
    return {
      kind: "sync_paused",
      reason: staleStagedBlobReason(input.blobId),
    };
  }

  // Only an unpublished upload can retry under the same key.
  if (input.existing && (input.isPinned || input.existing.state !== "staged")) {
    return {
      kind: "rejected",
      code: "blob_already_live",
      sizeBytes: input.sizeBytes,
    };
  }

  if (input.existing && input.existing.sizeBytes !== input.sizeBytes) {
    return {
      kind: "rejected",
      code: "blob_size_changed",
      previousSizeBytes: input.existing.sizeBytes,
      sizeBytes: input.sizeBytes,
    };
  }

  if (input.existing) return { kind: "staged", storageDeltaBytes: 0 };
  return (
    checkStorageQuota(input.storage, input.sizeBytes) ?? {
      kind: "staged",
      storageDeltaBytes: input.sizeBytes,
    }
  );
}
