import type { SocketSession } from "../connections/session";
import type { CoordinatorStores } from "../storage/unit-of-work";
import type { Commit } from "./commit";
import { isRestorePayloadCompatible } from "./entry-policy";
import type { Mutation, RestoreInput, RestoreResult, RestoreEntryVersionBatchResult } from "./types";

type Stores = Pick<CoordinatorStores, "entries" | "versions" | "state">;
type RejectedRestore = Extract<RestoreEntryVersionBatchResult, { status: "rejected" }>;
type PreparedRestore =
	| RejectedRestore
	| {
			status: "ready";
			entryId: string;
			versionId: string;
			sourceRevision: number;
			mutation: Mutation;
	  };

function prepareRestore(stores: Stores, restore: RestoreInput, now: number): PreparedRestore {
	const { entryId, versionId, baseRevision, op, blobId, encryptedMetadata } = restore;
	const current = stores.entries.readEntry(entryId);
	if (!current) return rejectedRestore(restore, "not_found", "entry not found");

	const target = stores.versions.readEntryVersion(entryId, versionId, now);
	if (!target) return rejectedRestore(restore, "not_found", "requested version was not found");

	if (current.revision !== baseRevision) {
		return {
			status: "rejected",
			entryId,
			versionId,
			code: "stale_revision",
			message: `expected base revision ${current.revision} but received ${baseRevision}`,
			expectedBaseRevision: current.revision,
			receivedBaseRevision: baseRevision,
		};
	}
	if (
		!isRestorePayloadCompatible({
			targetOp: target.op_type,
			targetBlobId: target.blob_id,
			restoreOp: op,
			restoreBlobId: blobId,
		})
	) {
		return rejectedRestore(
			restore,
			"version_mismatch",
			"restore payload does not match the requested version",
		);
	}
	return {
		status: "ready",
		entryId,
		versionId,
		sourceRevision: target.source_revision,
		mutation: { mutationId: crypto.randomUUID(), entryId, baseRevision, op, blobId, encryptedMetadata },
	};
}

export async function restoreEntries(
	stores: Stores,
	commitBatch: Commit,
	session: SocketSession,
	input: { restores: RestoreInput[] },
): Promise<RestoreResult> {
	const now = Date.now();
	const prepared = input.restores.map((restore) => prepareRestore(stores, restore, now));
	const mutations = prepared.flatMap((restore) => (restore.status === "ready" ? [restore.mutation] : []));
	const batch = mutations.length
		? await commitBatch(session, { mutations }, { forcedHistoryBefore: "before_restore" })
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

function rejectedRestore(
	restore: Pick<RestoreInput, "entryId" | "versionId">,
	code: string,
	message: string,
): RejectedRestore {
	return {
		status: "rejected",
		entryId: restore.entryId,
		versionId: restore.versionId,
		code,
		message,
	};
}
