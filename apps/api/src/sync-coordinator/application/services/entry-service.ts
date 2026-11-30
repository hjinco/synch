import { SyncCoordinatorApplicationError } from "../errors/coordinator-errors";
import {
	decideDeletedEntryPurge,
	isRestorePayloadCompatible,
} from "../../domain/entry-policy";
import type {
	CommitMutationPayload,
	DeletedEntriesPurgeResult,
	DeletedEntriesListedMessage,
	EntryStatesListedMessage,
	EntryVersionsListedMessage,
	ListDeletedEntriesMessage,
	ListEntryStatesMessage,
	ListEntryVersionsMessage,
	PurgeDeletedEntriesMessage,
	PurgeDeletedEntryBatchResult,
	RestoreEntryVersionBatchResult,
	RestoreEntryVersionMessage,
	RestoreEntryVersionResult,
	RestoreEntryVersionsMessage,
	RestoreEntryVersionsResult,
	SocketSession,
} from "../dto/types";
import type { CoordinatorUnitOfWork } from "../ports/outbound";
import type { BlobGcService } from "./blob-gc-service";
import type { MutationService } from "./mutation-service";

const MAX_HISTORY_BATCH = 100;
const MAX_DELETED_ENTRIES_BATCH = 100;
const MAX_ENTRY_STATE_BATCH = 500;

type RestoreInput = RestoreEntryVersionsMessage["restores"][number];
type RejectedRestore = Extract<RestoreEntryVersionBatchResult, { status: "rejected" }>;
type PurgeOutcome = { result: PurgeDeletedEntryBatchResult; candidateBlobIds: string[] };

type PreparedRestore = RejectedRestore | {
	status: "ready";
	entryId: string;
	versionId: string;
	sourceRevision: number;
	mutation: CommitMutationPayload;
};

export class EntryService {
	constructor(
		private readonly unitOfWork: CoordinatorUnitOfWork<
			"entries" | "versions" | "state"
		>,
		private readonly mutationService: Pick<
			MutationService,
			"commitMutation" | "commitMutations"
		>,
		private readonly blobGcService: Pick<BlobGcService, "collectPurgedBlobs">,
	) {}

	listEntryStates(
		_session: SocketSession,
		message: ListEntryStatesMessage,
	): EntryStatesListedMessage {
		const effectiveLimit = Math.min(message.limit, MAX_ENTRY_STATE_BATCH);
		const currentCursor = this.unitOfWork.stores.state.currentCursor();
		const targetCursor =
			message.targetCursor === null ? currentCursor : message.targetCursor;
		validateCursorRange(message, targetCursor, currentCursor);
		const entries = this.unitOfWork.stores.entries.listEntryStates(
			message.sinceCursor,
			targetCursor,
			message.after,
			effectiveLimit + 1,
			message.entryIds,
		);
		const totalEntries = this.unitOfWork.stores.entries.countEntryStates(
			message.sinceCursor,
			targetCursor,
			message.entryIds,
		);
		const hasMore = entries.length > effectiveLimit;
		const page = hasMore ? entries.slice(0, effectiveLimit) : entries;
		const last = page.at(-1);

		return {
			type: "entry_states_listed",
			requestId: message.requestId,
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
		_session: SocketSession,
		message: ListDeletedEntriesMessage,
	): Promise<DeletedEntriesListedMessage> {
		const now = Date.now();
		const effectiveLimit = Math.min(message.limit, MAX_DELETED_ENTRIES_BATCH);
		const entries = this.unitOfWork.stores.entries.listDeletedEntries(
			message.before,
			now,
			effectiveLimit + 1,
		);
		const hasMore = entries.length > effectiveLimit;
		const page = hasMore ? entries.slice(0, effectiveLimit) : entries;
		const last = page.at(-1);

		return {
			type: "deleted_entries_listed",
			requestId: message.requestId,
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
		_session: SocketSession,
		message: ListEntryVersionsMessage,
	): Promise<EntryVersionsListedMessage> {
		const now = Date.now();
		const effectiveLimit = Math.min(message.limit, MAX_HISTORY_BATCH);
		const versions = this.unitOfWork.stores.versions.listEntryVersions(
			message.entryId,
			message.before,
			now,
			effectiveLimit + 1,
		);
		const hasMore = versions.length > effectiveLimit;
		const page = hasMore ? versions.slice(0, effectiveLimit) : versions;
		if (
			page.length === 0 &&
			!this.unitOfWork.stores.entries.readEntry(message.entryId)
		) {
			throw new SyncCoordinatorApplicationError("not_found", {
				message: "entry history not found",
			});
		}
		const last = page.at(-1);

		return {
			type: "entry_versions_listed",
			requestId: message.requestId,
			entryId: message.entryId,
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

	async restoreEntryVersion(
		session: SocketSession,
		message: RestoreEntryVersionMessage,
	): Promise<RestoreEntryVersionResult> {
		const restore = this.prepareRestore(message, Date.now());
		if (restore.status === "rejected") {
			const details = restore.code === "stale_revision"
				? { expectedBaseRevision: restore.expectedBaseRevision, receivedBaseRevision: restore.receivedBaseRevision }
				: { message: restore.message };
			throw new SyncCoordinatorApplicationError(restore.code, details);
		}

		const { message: result, broadcastCursor } = await this.mutationService.commitMutation(
			session,
			{ type: "commit_mutation", requestId: message.requestId, mutation: restore.mutation },
			{ forcedHistoryBefore: "before_restore" },
		);
		if (result.type === "commit_rejected") {
			throw new SyncCoordinatorApplicationError(result.code, { message: result.message });
		}
		return {
			message: {
				type: "entry_version_restored",
				requestId: message.requestId,
				entryId: restore.entryId,
				restoredFromVersionId: restore.versionId,
				restoredFromRevision: restore.sourceRevision,
				cursor: result.cursor,
				revision: result.revision,
			},
			broadcastCursor,
		};
	}

	async restoreEntryVersions(
		session: SocketSession,
		message: RestoreEntryVersionsMessage,
	): Promise<RestoreEntryVersionsResult> {
		const now = Date.now();
		const prepared = message.restores.map((restore) => this.prepareRestore(restore, now));
		const mutations = prepared.flatMap((restore) => restore.status === "ready" ? [restore.mutation] : []);
		const batch = mutations.length ? await this.mutationService.commitMutations(
			session,
			{ type: "commit_mutations", requestId: message.requestId, mutations },
			{ forcedHistoryBefore: "before_restore" },
		) : null;

		// The commit returns one result per submitted mutation, in submission order.
		const commits = batch?.message.results.values();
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
			message: {
				type: "entry_versions_restored",
				requestId: message.requestId,
				cursor: batch?.message.cursor ?? this.unitOfWork.stores.state.currentCursor(),
				results,
			},
			broadcastCursor: batch?.broadcastCursor ?? null,
		};
	}

	async purgeDeletedEntries(
		session: SocketSession,
		message: PurgeDeletedEntriesMessage,
	): Promise<DeletedEntriesPurgeResult> {
		const now = Date.now();
		const results: PurgeDeletedEntryBatchResult[] = [];
		const candidateBlobIds = new Set<string>();
		for (const entry of message.entries) {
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
			message: { type: "deleted_entries_purged", requestId: message.requestId, results },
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
	message: ListEntryStatesMessage,
	targetCursor: number,
	currentCursor: number,
): void {
	if (message.sinceCursor > currentCursor) {
		throw new EntrySyncRequestError(
			"cursor_ahead_of_server",
			"Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
		);
	}

	if (targetCursor < message.sinceCursor || targetCursor > currentCursor) {
		throw new EntrySyncRequestError(
			"invalid_cursor_range",
			`Entry-state cursor range must satisfy sinceCursor <= targetCursor <= currentCursor (${message.sinceCursor} <= ${targetCursor} <= ${currentCursor}).`,
		);
	}

	if (
		message.after !== null &&
		(message.after.updatedSeq <= message.sinceCursor ||
			message.after.updatedSeq > targetCursor)
	) {
		throw new EntrySyncRequestError(
			"invalid_cursor_range",
			`Entry-state page cursor ${message.after.updatedSeq} must be within (${message.sinceCursor}, ${targetCursor}].`,
		);
	}
}

class EntrySyncRequestError extends Error {
	constructor(
		readonly code: "cursor_ahead_of_server" | "invalid_cursor_range",
		message: string,
	) {
		super(message);
		this.name = "EntrySyncRequestError";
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
