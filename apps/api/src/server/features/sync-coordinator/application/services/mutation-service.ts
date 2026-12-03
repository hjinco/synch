import { SyncCoordinatorApplicationError } from "../errors/coordinator-errors";
import { decideEntryMutation } from "../../domain/entry-policy";
import type {
	BlobObjectKeyBuilder,
	BlobObjectRepository,
	CoordinatorUnitOfWork,
	VaultStateStore,
} from "../ports/outbound";
import type {
	CommitMutationBatchResult,
	CommitMutationAcceptedBatchResult,
	CommitMutationRejectedBatchResult,
	CommitMutationMessage,
	CommitMutationResult,
	CommitMutationsMessage,
	CommitMutationsResult,
	SocketSession,
} from "../dto/types";
import type { BlobGcService } from "./blob-gc-service";
import type { HealthService } from "./health-service";

type MutationUnitOfWork = CoordinatorUnitOfWork<
	"entries" | "versions" | "blobs" | "blobReferences" | "state"
>;

type MutationOutcome =
	| (Omit<CommitMutationAcceptedBatchResult, "status"> & { status: "applied" | "replayed" })
	| CommitMutationRejectedBatchResult;

type CommitOptions = { forcedHistoryBefore?: "before_restore" | null };

type MutationBatch = {
	session: SocketSession;
	now: number;
	versionExpiresAt: number;
	forcedHistoryBefore: "before_restore" | null;
	unavailableBlobIds: ReadonlySet<string>;
	seenMutationIds: Set<string>;
	nextCursor: () => number;
};

export class MutationService {
	constructor(
		private readonly unitOfWork: MutationUnitOfWork,
		private readonly blobGcService: Pick<BlobGcService, "scheduleNext">,
		private readonly vaultStateStore: Pick<
			VaultStateStore,
			"readVersionHistoryRetentionDays"
		>,
		private readonly blobRepository: BlobObjectRepository,
		private readonly objectKeyBuilder: BlobObjectKeyBuilder,
		private readonly blobGracePeriodMs: number,
		private readonly healthService: Pick<HealthService, "scheduleSummaryFlush">,
	) {}

	async commitMutations(
		session: SocketSession,
		message: CommitMutationsMessage,
		options: CommitOptions = {},
	): Promise<CommitMutationsResult> {
		const upsertBlobIds = new Set<string>();
		for (const { op, blobId } of message.mutations) {
			if (op === "upsert" && blobId) upsertBlobIds.add(blobId);
		}
		const unavailableBlobIds = new Set<string>();
		await Promise.all(
			Array.from(upsertBlobIds, async (blobId) => {
				const blobExists = await this.blobRepository.exists(
					this.objectKeyBuilder.blobObjectKey(session.vaultId, blobId),
				);
				if (!blobExists) {
					unavailableBlobIds.add(blobId);
				}
			}),
		);

		const now = Date.now();
		const versionHistoryRetentionMs =
			this.vaultStateStore.readVersionHistoryRetentionDays() * DAY_IN_MS;
		const result = this.unitOfWork.run((stores) => {
			if (stores.state.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
			let broadcastCursor: number | null = null;
			const readCursor = () => {
				if (stores.state.readVaultId() !== session.vaultId)
					throw new Error("durable object vault id mismatch");
				return stores.state.currentCursor();
			};
			const results: CommitMutationBatchResult[] = [];
			let highestResponseCursor: number | null = null;
			const batch: MutationBatch = {
				session,
				now,
				versionExpiresAt: now + versionHistoryRetentionMs,
				forcedHistoryBefore: options.forcedHistoryBefore ?? null,
				unavailableBlobIds,
				seenMutationIds: new Set(),
				nextCursor: () => (broadcastCursor ?? readCursor()) + 1,
			};

			for (const mutation of message.mutations) {
				const outcome = this.applyMutation(stores, mutation, batch);
				if (outcome.status === "rejected") {
					results.push(outcome);
					continue;
				}
				results.push({ ...outcome, status: "accepted" });
				highestResponseCursor = Math.max(highestResponseCursor ?? 0, outcome.cursor);
				if (outcome.status === "applied") broadcastCursor = outcome.cursor;
			}

			if (broadcastCursor !== null) stores.state.saveCommit(broadcastCursor, now);
			const responseCursor = highestResponseCursor ?? readCursor();
			return {
				message: {
					type: "commit_mutations_committed",
					requestId: message.requestId,
					cursor: responseCursor,
					results,
				},
				broadcastCursor,
			} satisfies CommitMutationsResult;
		});

		if (result.broadcastCursor !== null) {
			await this.blobGcService.scheduleNext();
			await this.healthService.scheduleSummaryFlush();
		}
		return result;
	}

	private applyMutation(
		stores: MutationUnitOfWork["stores"],
		mutation: CommitMutationMessage["mutation"],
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

			const nextBlobState = stores.blobs.readBlob(nextBlobId)?.state;
			if (!nextBlobState) {
				return {
					status: "rejected",
					mutationId,
					entryId: mutation.entryId,
					code: "blob_not_staged",
					message: `blob ${nextBlobId} was not staged`,
				};
			}

			if (nextBlobState === "pending_delete") {
				stores.blobs.updateState(
					nextBlobId,
					"staged",
					now + this.blobGracePeriodMs,
				);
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

		if (nextBlobId) {
			stores.blobs.updateState(nextBlobId, "live", null);
		}
		// Replacing the current reference starts retirement even when history
		// still pins the ciphertext. GC separately waits for that history to expire.
		if (
			currentBlobId &&
			currentBlobId !== nextBlobId &&
			!stores.blobReferences.read(currentBlobId, now).hasCurrentReference
		) {
			stores.blobs.updateState(currentBlobId, "pending_delete", now);
		}

		return {
			status: "applied",
			mutationId,
			cursor,
			entryId: mutation.entryId,
			revision: mutationDecision.revision,
		};
	}

	async commitMutation(
		session: SocketSession,
		message: CommitMutationMessage,
		options: CommitOptions = {},
	): Promise<CommitMutationResult> {
		const batch = await this.commitMutations(
			session,
			{
				type: "commit_mutations",
				requestId: message.requestId,
				mutations: [message.mutation],
			},
			options,
		);
		const result = batch.message.results[0];
		if (!result) {
			throw new Error("commit batch returned no result");
		}

		if (result.status === "accepted") {
			return {
				message: {
					type: "commit_accepted",
					requestId: message.requestId,
					cursor: result.cursor,
					entryId: result.entryId,
					revision: result.revision,
				},
				broadcastCursor: batch.broadcastCursor,
			};
		}

		return {
			message: {
				type: "commit_rejected",
				requestId: message.requestId,
				code: result.code,
				message: result.message,
				expectedBaseRevision: result.expectedBaseRevision,
				receivedBaseRevision: result.receivedBaseRevision,
			},
			broadcastCursor: null,
		};
	}
}

const DAY_IN_MS = 24 * 60 * 60 * 1000;
