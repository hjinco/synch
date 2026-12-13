import type { CoordinatorStores } from "../ports/unit-of-work";
import type { Commit } from "./commit";
import { decideRestore, rejectedRestore, type PreparedRestore } from "../../domain/replication/restore-policy";
import type { Mutation, RestoreInput, RestoreResult, RestoreEntryVersionBatchResult } from "../../domain/replication/types";
import type { EntrySession } from "../ports/session";

type Stores = Pick<CoordinatorStores, "entries" | "versions" | "state">;

function prepareRestores(stores: Stores, restores: readonly RestoreInput[], now: number): PreparedRestore[] {
	return restores.map((restore) => {
		const current = stores.entries.readEntry(restore.entryId);
		const target = current ? stores.versions.readRestoreSource(restore.entryId, restore.versionId) : null;
		return decideRestore(restore, current, target, now);
	});
}

// V2 restore requests have no mutation ID. Only allocate IDs for submitted items.
function createRestoreMutations(prepared: readonly PreparedRestore[], newId: () => string): Mutation[] {
	return prepared.flatMap((restore) => restore.status === "ready"
		? [{ ...restore.mutation, mutationId: newId() }]
		: []);
}

export async function restoreEntries(
	stores: Stores,
	commitBatch: Commit,
	author: EntrySession,
	input: { restores: RestoreInput[] },
	now: number,
	newId: () => string,
): Promise<RestoreResult> {
	const prepared = prepareRestores(stores, input.restores, now);
	const mutations = createRestoreMutations(prepared, newId);
	const batch = mutations.length
		? await commitBatch(author, { mutations }, "restore")
		: null;

	// The commit returns one result per submitted mutation, in submission order.
	const commits = batch?.results.values();
	const results = prepared.map((restore): RestoreEntryVersionBatchResult => {
		if (restore.status === "rejected") return restore;
		const commit = commits?.next().value;
		if (!commit)
			return rejectedRestore(
				restore,
				"restore_commit_pending",
				"entry version restore has not been committed",
			);
		if (commit.status === "rejected") {
			return {
				...rejectedRestore(restore, commit.code, commit.message),
				expectedBaseRevision: commit.expectedBaseRevision,
				receivedBaseRevision: commit.receivedBaseRevision,
			};
		}
		return {
			status: "accepted",
			entryId: restore.entryId,
			restoredFromVersionId: restore.versionId,
			restoredFromRevision: restore.sourceRevision,
			cursor: commit.cursor,
			revision: commit.revision,
		};
	});
	return {
		cursor: batch?.cursor ?? stores.state.currentCursor(),
		results,
		broadcastCursor: batch?.broadcastCursor ?? null,
	};
}
