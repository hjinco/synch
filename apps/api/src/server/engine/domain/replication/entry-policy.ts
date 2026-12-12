import type { CurrentEntry, EntryVersionCapture, CommittedEntry } from "./revision";
import type { CommitMutationAcceptedBatchResult, CommitMutationRejectedBatchResult, EntryAuthor, Mutation } from "./types";

export const AUTO_ENTRY_VERSION_BUCKET_MS = 5 * 60 * 1000;


export type EntryMutationDecision =
	| CommitMutationRejectedBatchResult
	| { status: "replayed"; result: CommitMutationAcceptedBatchResult }
	| {
			status: "apply";
			entry: CommittedEntry;
			history: EntryVersionCapture | null;
			result: CommitMutationAcceptedBatchResult;
			releasedBlobId: string | null;
	  };

export type BlobAvailability = "available" | "missing_object" | "missing_row";

type MutationFacts = {
	mutation: Mutation;
	current: CurrentEntry | null;
	blob: BlobAvailability;
	cursor: number;
	author: EntryAuthor;
	now: number;
	versionExpiresAt: number;
	forcedHistoryBefore: "before_restore" | null;
};

export function resolveMutationRevision(
	mutation: Mutation,
	current: CurrentEntry | null,
	duplicate: boolean,
): Exclude<EntryMutationDecision, { status: "apply" }> | null {
	const { entryId, baseRevision, mutationId } = mutation;
	const rejected = { status: "rejected", entryId, mutationId } as const;
	if (duplicate) {
		return { ...rejected, code: "duplicate_mutation_id", message: `duplicate mutation id ${mutationId} in batch` };
	}
	if (current?.lastMutationId === mutationId) {
		return {
			status: "replayed",
			result: { status: "accepted", entryId, mutationId, revision: current.revision, cursor: current.updatedSeq },
		};
	}
	const previousRevision = current?.revision ?? 0;
	if (previousRevision !== baseRevision) {
		return {
			...rejected, code: "stale_revision", expectedBaseRevision: previousRevision, receivedBaseRevision: baseRevision,
			message: `expected base revision ${previousRevision} but received ${baseRevision}`,
		};
	}
	return null;
}

export function decideNewEntryMutation(input: MutationFacts): Exclude<EntryMutationDecision, { status: "replayed" }> {
	const { current, mutation, author, now } = input;
	const { entryId, mutationId } = mutation;
	const rejected = { status: "rejected", entryId, mutationId } as const;
	const deleted = mutation.op === "delete";
	const blobId = deleted ? null : mutation.blobId;
	if (blobId && input.blob === "missing_object") {
		return { ...rejected, code: "blob_not_found", message: `blob ${blobId} is not available` };
	}
	if (blobId && input.blob === "missing_row") {
		return { ...rejected, code: "blob_not_staged", message: `blob ${blobId} was not staged` };
	}
	const entry: CommittedEntry = {
		entryId,
		revision: mutation.baseRevision + 1,
		blobId,
		deleted,
		encryptedMetadata: mutation.encryptedMetadata,
		updatedSeq: input.cursor + 1,
		updatedAt: now,
		updatedByUserId: author.userId,
		updatedByLocalVaultId: author.localVaultId,
		lastMutationId: mutationId,
	};
	return {
		status: "apply",
		entry,
		history: captureHistory(input, entry),
		result: { status: "accepted", entryId, mutationId, revision: entry.revision, cursor: entry.updatedSeq },
		releasedBlobId: current && current.blobId !== blobId ? current.blobId : null,
	};
}

function captureHistory(input: MutationFacts, entry: CommittedEntry): EntryVersionCapture | null {
	if (!input.current) return null;
	const reason = entry.deleted ? "before_delete" : input.forcedHistoryBefore ?? "auto";
	const image = reason === "auto" ? entry : input.current;
	return {
		entryId: entry.entryId,
		sourceRevision: image.revision,
		opType: image.deleted ? "delete" : "upsert",
		blobId: image.blobId,
		encryptedMetadata: image.encryptedMetadata,
		reason,
		bucketStartMs: reason === "auto"
			? Math.floor(input.now / AUTO_ENTRY_VERSION_BUCKET_MS) * AUTO_ENTRY_VERSION_BUCKET_MS
			: null,
		createdAt: input.now,
		expiresAt: input.versionExpiresAt,
		createdByUserId: input.author.userId,
		createdByLocalVaultId: input.author.localVaultId,
	};
}

export function isRestorePayloadCompatible(input: {
	targetOp: "upsert" | "delete";
	targetBlobId: string | null;
	restoreOp: "upsert" | "delete";
	restoreBlobId: string | null;
}): boolean {
	return (
		input.targetOp === input.restoreOp &&
		input.targetBlobId === input.restoreBlobId
	);
}

export type DeletedEntryPurgeDecision =
	| { kind: "not_found" }
	| { kind: "not_deleted" }
	| { kind: "stale_revision"; expectedRevision: number }
	| { kind: "no_history" }
	| { kind: "accepted" };

export function decideDeletedEntryPurge(input: {
	current: { revision: number; deleted: boolean } | null;
	receivedRevision: number;
	hasRestorableHistory: boolean;
}): DeletedEntryPurgeDecision {
	if (!input.current) {
		return { kind: "not_found" };
	}
	if (!input.current.deleted) {
		return { kind: "not_deleted" };
	}
	if (input.current.revision !== input.receivedRevision) {
		return {
			kind: "stale_revision",
			expectedRevision: input.current.revision,
		};
	}
	if (!input.hasRestorableHistory) {
		return { kind: "no_history" };
	}
	return { kind: "accepted" };
}
