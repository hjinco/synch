import { SyncCoordinatorApplicationError } from "../errors";
import type { VaultActivity } from "./activity";
import type { BlobDeletion } from "../blobs/deletion";
import type { BlobGc } from "../blobs/gc";
import { staleStagedBlobId, STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import type { CoordinatorStores } from "../ports/unit-of-work";
import {
  assessRepair,
  finishRepair,
  MAX_REPAIRABLE_STALE_STAGED_BLOBS,
  type SyncRepairResult,
} from "../../domain/vault-health/repair-policy";
import type { ReportError } from "../ports/runtime";

type Dependencies = {
  deletion: Pick<BlobDeletion, "deleteStaleStage">;
  now: () => number;
  reportError: ReportError;
  stores: Pick<CoordinatorStores, "blobs" | "state">;
  gc: Pick<BlobGc, "readNextGcAt" | "scheduleNow">;
};

// A second repair must not mistake the first repair's in-flight deletes
// for an empty staging area and resume the vault too early.
export function createSyncRepair(activity: VaultActivity, deps: Dependencies) {
  let active: { vaultId: string; task: Promise<SyncRepairResult> } | undefined;
  return function repair(vaultId: string): Promise<SyncRepairResult> {
    if (active) {
      if (active.vaultId !== vaultId)
        return Promise.reject(new SyncCoordinatorApplicationError("vault_mismatch"));
      return active.task;
    }
    const task = activity
      .run(() => repairSyncState(deps, vaultId))
      .finally(() => {
        active = undefined;
      });
    active = { vaultId, task };
    return task;
  };
}

export async function repairSyncState(
  { stores, deletion, gc, now: readTime, reportError }: Dependencies,
  vaultId: string,
): Promise<SyncRepairResult> {
  if (!stores.state.vaultStateExistsFor(vaultId)) {
    return {
      status: "not_paused",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 0,
      nextGcAt: null,
      pause: null,
    };
  }

  const now = readTime();
  const pause = stores.state.readSyncPause();
  const staleBlobs = stores.blobs.listStaleStagedBlobs(
    now - STAGED_BLOB_STALE_MS,
    MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1,
  );

  const blocked = assessRepair(pause, staleBlobs.length);
  if (blocked) return blocked;

  let deletedStagedBlobCount = 0;
  let issue: SyncRepairResult["issue"];

  for (const { blobId } of staleBlobs) {
    const result = await deletion.deleteStaleStage(vaultId, blobId, now);
    switch (result.kind) {
      case "skipped":
        break;
      case "deleted":
        deletedStagedBlobCount++;
        break;
      case "protected":
        issue = "referenced_staged_blob";
        break;
      case "failed":
        reportError("[sync-repair] blob object deletion failed", {
          vaultId,
          blobId,
          error: result.error instanceof Error ? result.error.message : String(result.error),
        });
        issue = "blob_storage_delete_failed";
        break;
    }
  }

  // Scheduling can yield to a new pause. Keep the final checks and clear synchronous.
  await gc.scheduleNow(now);
  const remainingStaleBlobs = stores.blobs.listStaleStagedBlobs(
    now - STAGED_BLOB_STALE_MS,
    MAX_REPAIRABLE_STALE_STAGED_BLOBS + 1,
  );
  const nextGcAt = gc.readNextGcAt(now);

  const current = stores.state.readSyncPause();
  if (current?.pausedAt !== pause?.pausedAt || current?.reason !== pause?.reason)
    issue ??= "pause_changed";
  // A GC claim or a failed delete moves the triggering blob out of the
  // staged index. Wait for storage confirmation before clearing its pause.
  const trigger = current && staleStagedBlobId(current.reason);
  if (trigger && stores.blobs.readBlob(trigger)?.state === "deleting")
    issue ??= "blob_deletion_pending";
  const result = finishRepair(
    current,
    deletedStagedBlobCount,
    remainingStaleBlobs.length,
    nextGcAt,
    issue,
  );
  if (pause && result.status === "repaired") stores.state.clearSyncPause();
  return result;
}
