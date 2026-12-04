import { prepareBlobReference, replaceBlobReference } from "../blobs/references";
import type { SocketSession } from "../connections/session";
import type { CoordinatorStores } from "../storage/unit-of-work";
import { decideEntryMutation } from "./entry-policy";
import type {
	CommitMutationAcceptedBatchResult,
	CommitMutationRejectedBatchResult,
	Mutation,
} from "./types";

type MutationOutcome =
	| (Omit<CommitMutationAcceptedBatchResult, "status"> & { status: "applied" | "replayed" })
	| CommitMutationRejectedBatchResult;

export type MutationBatch = {
	blobGracePeriodMs: number;
	session: SocketSession;
	now: number;
	versionExpiresAt: number;
	forcedHistoryBefore: "before_restore" | null;
	unavailableBlobIds: ReadonlySet<string>;
	seenMutationIds: Set<string>;
	nextCursor: () => number;
};

export function applyMutation(
	stores: Pick<CoordinatorStores, "entries" | "versions" | "blobs" | "blobReferences">,
	mutation: Mutation,
	batch: MutationBatch,
): MutationOutcome {
	const { session, now } = batch;
	const mutationId = mutation.mutationId.trim();
	if (batch.seenMutationIds.has(mutationId)) {
		return {
			status: "rejected",
			mutationId,
			entryId: mutation.entryId,
			code: "duplicate_mutation_id",
			message: `duplicate mutation id ${mutationId} in batch`,
		};
	}
	batch.seenMutationIds.add(mutationId);

	const current = stores.entries.readMutationEntry(mutation.entryId);
	const mutationDecision = decideEntryMutation({
		current,
		mutationId,
		baseRevision: mutation.baseRevision,
		op: mutation.op,
		blobId: mutation.blobId,
		forcedHistoryBefore: batch.forcedHistoryBefore,
		now,
	});

	if (mutationDecision.kind === "idempotent") {
		if (!current) {
			throw new Error("idempotent mutation has no current entry");
		}
		return {
			status: "replayed",
			mutationId,
			cursor: current.updatedSeq,
			entryId: current.entryId,
			revision: current.revision,
		};
	}

	if (mutationDecision.kind === "stale_revision") {
		return {
			status: "rejected",
			mutationId,
			entryId: mutation.entryId,
			code: "stale_revision",
			message: `expected base revision ${mutationDecision.expectedBaseRevision} but received ${mutationDecision.receivedBaseRevision}`,
			expectedBaseRevision: mutationDecision.expectedBaseRevision,
			receivedBaseRevision: mutationDecision.receivedBaseRevision,
		};
	}

	const nextBlobId = mutationDecision.nextBlobId;
	const currentBlobId = current?.blobId ?? null;
	if (nextBlobId) {
		if (batch.unavailableBlobIds.has(nextBlobId)) {
			return {
				status: "rejected",
				mutationId,
				entryId: mutation.entryId,
				code: "blob_not_found",
				message: `blob ${nextBlobId} is not available`,
			};
		}

		if (!prepareBlobReference(stores, nextBlobId, now + batch.blobGracePeriodMs)) {
			return {
				status: "rejected",
				mutationId,
				entryId: mutation.entryId,
				code: "blob_not_staged",
				message: "blob " + nextBlobId + " was not staged",
			};
		}
	}

	if (mutationDecision.forcedHistoryBefore && current) {
		stores.versions.insertEntryVersion({
			versionId: crypto.randomUUID(),
			entryId: mutation.entryId,
			sourceRevision: current.revision,
			opType: current.deleted ? "delete" : "upsert",
			blobId: current.blobId,
			encryptedMetadata: current.encryptedMetadata,
			reason: mutationDecision.forcedHistoryBefore,
			bucketStartMs: null,
			createdAt: now,
			expiresAt: batch.versionExpiresAt,
			createdByUserId: session.userId,
			createdByLocalVaultId: session.localVaultId,
		});
	}

	const cursor = batch.nextCursor();
	stores.entries.upsertEntry({
		entryId: mutation.entryId,
		revision: mutationDecision.revision,
		blobId: nextBlobId,
		encryptedMetadata: mutation.encryptedMetadata,
		deleted: mutationDecision.nextDeleted,
		updatedSeq: cursor,
		updatedAt: now,
		updatedByUserId: session.userId,
		updatedByLocalVaultId: session.localVaultId,
		lastMutationId: mutationId,
	});

	if (mutationDecision.captureAutoVersion) {
		stores.versions.insertEntryVersion({
			versionId: crypto.randomUUID(),
			entryId: mutation.entryId,
			sourceRevision: mutationDecision.revision,
			opType: mutation.op,
			blobId: nextBlobId,
			encryptedMetadata: mutation.encryptedMetadata,
			reason: "auto",
			bucketStartMs: mutationDecision.autoVersionBucketStart,
			createdAt: now,
			expiresAt: batch.versionExpiresAt,
			createdByUserId: session.userId,
			createdByLocalVaultId: session.localVaultId,
		});
	}

	replaceBlobReference(stores, currentBlobId, nextBlobId, now);

	return {
		status: "applied",
		mutationId,
		cursor,
		entryId: mutation.entryId,
		revision: mutationDecision.revision,
	};
}
