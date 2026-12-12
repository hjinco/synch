import type { CoordinatorStores } from "../ports/unit-of-work";
import type { Commit } from "./commit";
import { decideRestore, rejectedRestore } from "../../domain/replication/restore-policy";
import type { RestoreInput, RestoreResult, RestoreEntryVersionBatchResult } from "../../domain/replication/types";
import type { EntrySession } from "../ports/session";

type Stores = Pick<CoordinatorStores, "entries" | "versions" | "state">;
export async function restoreEntries(
	stores: Stores,
	commitBatch: Commit,
	author: EntrySession,
	input: { restores: RestoreInput[] },
	now: number,
	newId: () => string,
): Promise<RestoreResult> {
	const prepared = input.restores.map((restore) => {
		const current = stores.entries.readEntry(restore.entryId);
		const target = current ? stores.versions.readRestoreSource(restore.entryId, restore.versionId) : null;
		return decideRestore(restore, current, target, now);
	});
	const mutations = prepared.flatMap((restore) => restore.status === "ready"
		? [{ ...restore.mutation, mutationId: newId() }]
		: []);
	const batch = mutations.length
		? await commitBatch(author, { mutations }, { forcedHistoryBefore: "before_restore" })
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
