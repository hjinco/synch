import type { SocketSession } from "../connections/session";
import { checkCursor, EntrySyncRequestError, SyncCoordinatorApplicationError } from "../errors";
import {
	decideDeletedEntryPurge,
	isRestorePayloadCompatible,
} from "./entry-policy";
import type { Mutation, RestoreInput, RestoreResult, ListStates, ListVersions, ListDeleted, EntryStates, EntryVersions, DeletedEntries, PurgeDeletedEntryBatchResult, RestoreEntryVersionBatchResult } from "./types";
import type { CoordinatorUnitOfWork } from "../storage";
import type { BlobGcService } from "../blob/blob-gc-service";
import type { MutationService } from "../mutation/mutation-service";

const MAX_HISTORY_BATCH = 100;
const MAX_DELETED_ENTRIES_BATCH = 100;
const MAX_ENTRY_STATE_BATCH = 500;

type RejectedRestore = Extract<RestoreEntryVersionBatchResult, { status: "rejected" }>;
type PurgeOutcome = { result: PurgeDeletedEntryBatchResult; candidateBlobIds: string[] };

type PreparedRestore = RejectedRestore | {
	status: "ready";
	entryId: string;
	versionId: string;
	sourceRevision: number;
	mutation: Mutation;
};

export class EntryService {
	constructor(
		private readonly unitOfWork: CoordinatorUnitOfWork<
			"entries" | "versions" | "state"
		>,
		private readonly mutationService: Pick<MutationService, "commitMutations">,
		private readonly blobGcService: Pick<BlobGcService, "collectPurgedBlobs">,
	) {}

	listEntryStates(
		input: ListStates,
	): EntryStates {
		const effectiveLimit = Math.min(input.limit, MAX_ENTRY_STATE_BATCH);
		const currentCursor = this.unitOfWork.stores.state.currentCursor();
		const targetCursor =
			input.targetCursor === null ? currentCursor : input.targetCursor;
		validateCursorRange(input, targetCursor, currentCursor);
		const entries = this.unitOfWork.stores.entries.listEntryStates(
			input.sinceCursor,
			targetCursor,
			input.after,
			effectiveLimit + 1,
			input.entryIds,
		);
		const totalEntries = this.unitOfWork.stores.entries.countEntryStates(
			input.sinceCursor,
			targetCursor,
			input.entryIds,
		);
		const hasMore = entries.length > effectiveLimit;
		const page = hasMore ? entries.slice(0, effectiveLimit) : entries;
		const last = page.at(-1);

		return {
			targetCursor,
			totalEntries,
			hasMore,
			nextAfter:
				hasMore && last
					? {
							updatedSeq: last.updated_seq,
							entryId: last.entry_id,
						}
					: null,
			entries: page.map((entry) => ({
				entryId: entry.entry_id,
				revision: entry.revision,
				blobId: entry.blob_id,
				blobSize: entry.deleted ? null : entry.blob_size ?? null,
				encryptedMetadata: entry.encrypted_metadata,
				deleted: entry.deleted,
				updatedSeq: entry.updated_seq,
				updatedAt: entry.updated_at,
			})),
		};
	}

	async listDeletedEntries(
		input: ListDeleted,
	): Promise<DeletedEntries> {
		const now = Date.now();
		const effectiveLimit = Math.min(input.limit, MAX_DELETED_ENTRIES_BATCH);
		const entries = this.unitOfWork.stores.entries.listDeletedEntries(
			input.before,
			now,
			effectiveLimit + 1,
		);
		const hasMore = entries.length > effectiveLimit;
		const page = hasMore ? entries.slice(0, effectiveLimit) : entries;
		const last = page.at(-1);

		return {
			entries: page.map((entry) => ({
				entryId: entry.entry_id,
				revision: entry.revision,
				encryptedMetadata: entry.encrypted_metadata,
				deletedAt: entry.deleted_at,
			})),
			hasMore,
			nextBefore:
				hasMore && last
					? {
							deletedAt: last.deleted_at,
							entryId: last.entry_id,
						}
					: null,
		};
	}

	async listEntryVersions(
		input: ListVersions,
	): Promise<EntryVersions> {
		const now = Date.now();
		const effectiveLimit = Math.min(input.limit, MAX_HISTORY_BATCH);
		const versions = this.unitOfWork.stores.versions.listEntryVersions(
			input.entryId,
			input.before,
			now,
			effectiveLimit + 1,
		);
		const hasMore = versions.length > effectiveLimit;
		const page = hasMore ? versions.slice(0, effectiveLimit) : versions;
		if (
			page.length === 0 &&
			!this.unitOfWork.stores.entries.readEntry(input.entryId)
		) {
			throw new SyncCoordinatorApplicationError("not_found", {
				message: "entry history not found",
			});
		}
		const last = page.at(-1);

		return {
			entryId: input.entryId,
			versions: page.map((version) => ({
				versionId: version.version_id,
				sourceRevision: version.source_revision,
				op: version.op_type,
				blobId: version.blob_id,
				encryptedMetadata: version.encrypted_metadata,
				reason: version.reason,
				capturedAt: version.captured_at,
			})),
			hasMore,
			nextBefore:
				hasMore && last
					? {
							capturedAt: last.captured_at,
							versionId: last.version_id,
						}
					: null,
		};
	}

	private prepareRestore(restore: RestoreInput, now: number): PreparedRestore {
		const { entryId, versionId, baseRevision, op, blobId, encryptedMetadata } = restore;
		const current = this.unitOfWork.stores.entries.readEntry(entryId);
		if (!current) return rejectedRestore(restore, "not_found", "entry not found");

		const target = this.unitOfWork.stores.versions.readEntryVersion(entryId, versionId, now);
		if (!target) return rejectedRestore(restore, "not_found", "requested version was not found");

		if (current.revision !== baseRevision) {
			return {
				status: "rejected", entryId, versionId, code: "stale_revision",
				message: `expected base revision ${current.revision} but received ${baseRevision}`,
				expectedBaseRevision: current.revision,
				receivedBaseRevision: baseRevision,
			};
		}
		if (!isRestorePayloadCompatible({
			targetOp: target.op_type, targetBlobId: target.blob_id, restoreOp: op, restoreBlobId: blobId,
		})) {
			return rejectedRestore(restore, "version_mismatch", "restore payload does not match the requested version");
		}
		return {
			status: "ready", entryId, versionId, sourceRevision: target.source_revision,
			mutation: { mutationId: crypto.randomUUID(), entryId, baseRevision, op, blobId, encryptedMetadata },
		};
	}

	async restoreEntryVersions(
		session: SocketSession,
		input: { restores: RestoreInput[] },
	): Promise<RestoreResult> {
		const now = Date.now();
		const prepared = input.restores.map((restore) => this.prepareRestore(restore, now));
		const mutations = prepared.flatMap((restore) => restore.status === "ready" ? [restore.mutation] : []);
		const batch = mutations.length ? await this.mutationService.commitMutations(
			session,
			{ mutations },
			{ forcedHistoryBefore: "before_restore" },
		) : null;

		// The commit returns one result per submitted mutation, in submission order.
		const commits = batch?.results.values();
		const results = prepared.map((restore): RestoreEntryVersionBatchResult => {
			if (restore.status === "rejected") return restore;
			const commit = commits?.next().value;
			if (!commit) return rejectedRestore(restore, "restore_commit_pending", "entry version restore has not been committed");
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
			cursor: batch?.cursor ?? this.unitOfWork.stores.state.currentCursor(),
			results,
			broadcastCursor: batch?.broadcastCursor ?? null,
		};
	}

	async purgeDeletedEntries(
		session: SocketSession,
		input: { entries: { entryId: string; revision: number }[] },
	) {
		const now = Date.now();
		const results: PurgeDeletedEntryBatchResult[] = [];
		const candidateBlobIds = new Set<string>();
		for (const entry of input.entries) {
			const outcome = this.unitOfWork.run((stores): PurgeOutcome => {
				if (stores.state.readSyncPause()) throw new SyncCoordinatorApplicationError("sync_paused");
				const { entryId, revision } = entry;
				const decision = decideDeletedEntryPurge({
					current: stores.entries.readMutationEntry(entryId),
					receivedRevision: revision,
					hasRestorableHistory: stores.versions.hasRestorableHistory(entryId, now),
				});
				if (decision.kind === "accepted") {
					const blobIds = stores.versions.listBlobIds(entryId);
					stores.versions.deleteEntryVersions(entryId);
					return { result: { status: "accepted", entryId }, candidateBlobIds: blobIds };
				}
				const code = decision.kind;
				const result: PurgeDeletedEntryBatchResult = code === "stale_revision"
					? {
						status: "rejected", entryId, code, expectedRevision: decision.expectedRevision,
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
		await this.blobGcService.collectPurgedBlobs(session.vaultId, blobIds);
		return {
			results,
			candidateBlobIds: blobIds,
		};
	}
}

const purgeRejectionMessages = {
	not_found: "entry not found",
	not_deleted: "entry is not deleted",
	no_history: "deleted entry has no restorable history",
};

function validateCursorRange(
	input: ListStates,
	targetCursor: number,
	currentCursor: number,
): void {
	checkCursor(input.sinceCursor, currentCursor);
	if (targetCursor < input.sinceCursor || targetCursor > currentCursor) {
		throw new EntrySyncRequestError(
			"invalid_cursor_range",
			`Entry-state cursor range must satisfy sinceCursor <= targetCursor <= currentCursor (${input.sinceCursor} <= ${targetCursor} <= ${currentCursor}).`,
		);
	}

	if (
		input.after !== null &&
		(input.after.updatedSeq <= input.sinceCursor ||
			input.after.updatedSeq > targetCursor)
	) {
		throw new EntrySyncRequestError(
			"invalid_cursor_range",
			`Entry-state page cursor ${input.after.updatedSeq} must be within (${input.sinceCursor}, ${targetCursor}].`,
		);
	}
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
