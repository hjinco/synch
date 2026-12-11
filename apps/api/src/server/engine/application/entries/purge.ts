import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { decideDeletedEntryPurge } from "../../domain/replication/entry-policy";
import type { PurgeInput, PurgeDeletedEntryBatchResult } from "../../domain/replication/types";

type PurgeOutcome = { result: PurgeDeletedEntryBatchResult; candidateBlobIds: string[] };

export async function purgeEntries(
	unitOfWork: CoordinatorUnitOfWork<"entries" | "versions" | "state">,
	collectPurgedBlobs: (vaultId: string, ids: readonly string[]) => Promise<void>,
	vaultId: string,
	input: PurgeInput,
	now: number,
) {
	if (unitOfWork.stores.state.readVaultId() !== vaultId) throw new SyncCoordinatorApplicationError("vault_mismatch");
	const results: PurgeDeletedEntryBatchResult[] = [];
	const candidateBlobIds = new Set<string>();
	for (const entry of input.entries) {
		const outcome = unitOfWork.run((stores): PurgeOutcome => {
			if (stores.state.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
			const { entryId, revision } = entry;
			const decision = decideDeletedEntryPurge({
				current: stores.entries.readEntry(entryId),
				receivedRevision: revision,
				hasRestorableHistory: stores.versions.hasRestorableHistory(entryId, now),
			});
			if (decision.kind === "accepted") {
				const blobIds = stores.versions.listBlobIds(entryId);
				stores.versions.deleteEntryVersions(entryId);
				return { result: { status: "accepted", entryId }, candidateBlobIds: blobIds };
			}
			const code = decision.kind;
			const result: PurgeDeletedEntryBatchResult =
				code === "stale_revision"
					? {
							status: "rejected",
							entryId,
							code,
							expectedRevision: decision.expectedRevision,
							message: `expected revision ${decision.expectedRevision} but received ${revision}`,
						}
					: { status: "rejected", entryId, code, message: purgeRejectionMessages[code] };
			return { result, candidateBlobIds: [] };
		});
		results.push(outcome.result);
		for (const blobId of outcome.candidateBlobIds) {
			candidateBlobIds.add(blobId);
		}
	}
	const blobIds = [...candidateBlobIds];
	await collectPurgedBlobs(vaultId, blobIds);
	return {
		results,
		candidateBlobIds: blobIds,
	};
}

const purgeRejectionMessages = {
	not_found: "entry not found",
	not_deleted: "entry is not deleted",
	no_history: "deleted entry has no restorable history",
};
