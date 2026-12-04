import { checkCursor, EntrySyncRequestError, SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorStores } from "../storage/unit-of-work";
import type {
	ListStates,
	ListVersions,
	ListDeleted,
	EntryStates,
	EntryVersions,
	DeletedEntries,
} from "./types";

const MAX_HISTORY_BATCH = 100;
const MAX_DELETED_ENTRIES_BATCH = 100;
const MAX_ENTRY_STATE_BATCH = 500;

export function createQueries(stores: Pick<CoordinatorStores, "entries" | "versions" | "state">) {
	function listEntryStates(input: ListStates): EntryStates {
		const effectiveLimit = Math.min(input.limit, MAX_ENTRY_STATE_BATCH);
		const currentCursor = stores.state.currentCursor();
		const targetCursor = input.targetCursor === null ? currentCursor : input.targetCursor;
		validateCursorRange(input, targetCursor, currentCursor);
		const entries = stores.entries.listEntryStates(
			input.sinceCursor,
			targetCursor,
			input.after,
			effectiveLimit + 1,
			input.entryIds,
		);
		const totalEntries = stores.entries.countEntryStates(input.sinceCursor, targetCursor, input.entryIds);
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
				blobSize: entry.deleted ? null : (entry.blob_size ?? null),
				encryptedMetadata: entry.encrypted_metadata,
				deleted: entry.deleted,
				updatedSeq: entry.updated_seq,
				updatedAt: entry.updated_at,
			})),
		};
	}

	function listDeletedEntries(input: ListDeleted): DeletedEntries {
		const now = Date.now();
		const effectiveLimit = Math.min(input.limit, MAX_DELETED_ENTRIES_BATCH);
		const entries = stores.entries.listDeletedEntries(input.before, now, effectiveLimit + 1);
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

	function listEntryVersions(input: ListVersions): EntryVersions {
		const now = Date.now();
		const effectiveLimit = Math.min(input.limit, MAX_HISTORY_BATCH);
		const versions = stores.versions.listEntryVersions(
			input.entryId,
			input.before,
			now,
			effectiveLimit + 1,
		);
		const hasMore = versions.length > effectiveLimit;
		const page = hasMore ? versions.slice(0, effectiveLimit) : versions;
		if (page.length === 0 && !stores.entries.readEntry(input.entryId)) {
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

	return {
		listStates: listEntryStates,
		listDeleted: listDeletedEntries,
		listVersions: listEntryVersions,
	};
}

function validateCursorRange(input: ListStates, targetCursor: number, currentCursor: number): void {
	checkCursor(input.sinceCursor, currentCursor);
	if (targetCursor < input.sinceCursor || targetCursor > currentCursor) {
		throw new EntrySyncRequestError(
			"invalid_cursor_range",
			`Entry-state cursor range must satisfy sinceCursor <= targetCursor <= currentCursor (${input.sinceCursor} <= ${targetCursor} <= ${currentCursor}).`,
		);
	}

	if (
		input.after !== null &&
		(input.after.updatedSeq <= input.sinceCursor || input.after.updatedSeq > targetCursor)
	) {
		throw new EntrySyncRequestError(
			"invalid_cursor_range",
			`Entry-state page cursor ${input.after.updatedSeq} must be within (${input.sinceCursor}, ${targetCursor}].`,
		);
	}
}
