import { purgeEntryHistory } from "../blobs/lifecycle";
import { enqueueCommitMaintenance } from "../maintenance/jobs";
import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { decideDeletedEntryPurge } from "../../domain/replication/entry-policy";
import type { PurgeInput, PurgeDeletedEntryBatchResult } from "../../domain/replication/types";

export async function purgeEntries(
  unitOfWork: CoordinatorUnitOfWork<
    "entries" | "versions" | "blobReferences" | "state" | "maintenance"
  >,
  wake: (vaultId: string) => Promise<void>,
  vaultId: string,
  input: PurgeInput,
  now: number,
) {
  const results = unitOfWork.run((stores) => {
    const session = stores.state.readSessionState();
    if (session?.vaultId !== vaultId) throw new SyncCoordinatorApplicationError("vault_mismatch");
    if (session.syncPausedAt !== null) throw new SyncCoordinatorApplicationError("sync_paused");

    const outcomes = input.entries.map(({ entryId, revision }): PurgeDeletedEntryBatchResult => {
      const decision = decideDeletedEntryPurge({
        current: stores.entries.readEntry(entryId),
        receivedRevision: revision,
        hasRestorableHistory: stores.versions.hasRestorableHistory(entryId, now),
      });
      if (decision.kind === "accepted") {
        purgeEntryHistory(stores, entryId, now);
        return { status: "accepted", entryId };
      }
      if (decision.kind === "stale_revision") {
        return {
          status: "rejected",
          entryId,
          code: decision.kind,
          expectedRevision: decision.expectedRevision,
          message: `expected revision ${decision.expectedRevision} but received ${revision}`,
        };
      }
      return {
        status: "rejected",
        entryId,
        code: decision.kind,
        message: purgeRejectionMessages[decision.kind],
      };
    });
    const changed = outcomes.some((result) => result.status === "accepted");
    if (changed) enqueueCommitMaintenance(stores, now, now);
    return { outcomes, changed };
  });

  if (results.changed) await wake(vaultId);
  return { results: results.outcomes };
}

const purgeRejectionMessages = {
  not_found: "entry not found",
  not_deleted: "entry is not deleted",
  no_history: "deleted entry has no restorable history",
};
