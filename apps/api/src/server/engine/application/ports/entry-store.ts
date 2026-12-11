import type { DeletedEntryPageCursor, EntryStatePageCursor, EntryVersionPageCursor } from "../../domain/replication/types";
import type {
	EntryVersionRecord,
	CurrentEntry,
	CommittedEntry,
} from "../../domain/replication/revision";
import type {
	DeletedEntry,
	EntryState,
	EntryVersionSummary,
	RestoreSource,
} from "../../domain/replication/projections";

export interface EntryStore {
	listEntryStates(
		sinceCursor: number,
		targetCursor: number,
		after: EntryStatePageCursor | null,
		limit: number,
		entryIds?: readonly string[],
	): EntryState[];
	countEntryStates(sinceCursor: number, targetCursor: number, entryIds?: readonly string[]): number;
	listDeletedEntries(
		before: DeletedEntryPageCursor | null,
		now: number,
		limit: number,
	): DeletedEntry[];
	readEntry(entryId: string): CurrentEntry | null;
	upsertEntry(input: CommittedEntry): void;
}

/** Listing filters before pagination. The restore decision checks the stored expiry at request time. */
export interface EntryVersionStore {
	listEntryVersions(
		entryId: string,
		before: EntryVersionPageCursor | null,
		now: number,
		limit: number,
	): EntryVersionSummary[];
	readRestoreSource(
		entryId: string,
		versionId: string,
	): RestoreSource | null;
	insertEntryVersion(input: EntryVersionRecord): boolean;
	hasRestorableHistory(entryId: string, now: number): boolean;
	listBlobIds(entryId: string): string[];
	deleteEntryVersions(entryId: string): void;
	expireEntryVersions(now: number): void;
}
