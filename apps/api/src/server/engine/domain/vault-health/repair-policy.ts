import type { SyncPauseState } from "./state";
import { pauseKind } from "./pause-policy";

export const MAX_REPAIRABLE_STALE_STAGED_BLOBS = 100;

export type SyncRepairIssue =
  | "pause_changed"
  | "unsupported_pause_reason"
  | "referenced_staged_blob"
  | "blob_deletion_pending"
  | "blob_storage_delete_failed"
  | "repair_limit_exceeded";

export type SyncRepairResult = {
  status: "repaired" | "not_paused" | "manual_repair_required";
  deletedStagedBlobCount: number;
  remainingStaleStagedBlobCount: number;
  nextGcAt: number | null;
  pause: SyncPauseState | null;
  issue?: SyncRepairIssue;
};

export function assessRepair(
  pause: SyncPauseState | null,
  staleCount: number,
): SyncRepairResult | null {
  if (pause && pauseKind(pause.reason) !== "stale_blob") {
    return repairRequiredResult(pause, staleCount, null, "unsupported_pause_reason");
  }

  if (staleCount > MAX_REPAIRABLE_STALE_STAGED_BLOBS) {
    return repairRequiredResult(pause, staleCount, null, "repair_limit_exceeded");
  }

  return null;
}

export function finishRepair(
  pause: SyncPauseState | null,
  deletedStagedBlobCount: number,
  remaining: number,
  nextGcAt: number | null,
  issue?: SyncRepairIssue,
): SyncRepairResult {
  if (issue || remaining > 0) {
    return repairRequiredResult(
      pause,
      remaining,
      nextGcAt,
      issue ?? "referenced_staged_blob",
      deletedStagedBlobCount,
    );
  }

  return {
    status: pause || deletedStagedBlobCount > 0 ? "repaired" : "not_paused",
    deletedStagedBlobCount,
    remainingStaleStagedBlobCount: 0,
    nextGcAt,
    pause: null,
  };
}

function repairRequiredResult(
  pause: SyncPauseState | null,
  remainingStaleStagedBlobCount: number,
  nextGcAt: number | null,
  issue: NonNullable<SyncRepairResult["issue"]>,
  deletedStagedBlobCount = 0,
): SyncRepairResult {
  return {
    status: "manual_repair_required",
    deletedStagedBlobCount,
    remainingStaleStagedBlobCount,
    nextGcAt,
    pause,
    issue,
  };
}
