import type { DeletedEntryPageCursor, EntryStatePageCursor, EntryVersionPageCursor } from "../entries/types";
import type {
	InsertEntryVersionInput,
	MutationEntrySnapshot,
	UpsertEntryInput,
} from "./entry-writes";
import type {
	DeletedEntry,
	EntryState,
	EntryVersionSummary,
	RestoreSource,
} from "./models";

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
	readEntry(entryId: string): MutationEntrySnapshot | null;
	upsertEntry(input: UpsertEntryInput): void;
}

/** History is readable only while its persisted expiresAt is strictly greater than now. */
export interface EntryVersionStore {
	listEntryVersions(
		entryId: string,
		before: EntryVersionPageCursor | null,
		now: number,
		limit: number,
	): EntryVersionSummary[];
	readEntryVersion(
		entryId: string,
		versionId: string,
		now: number,
	): RestoreSource | null;
	insertEntryVersion(input: InsertEntryVersionInput): boolean;
	hasRestorableHistory(entryId: string, now: number): boolean;
	listBlobIds(entryId: string): string[];
	deleteEntryVersions(entryId: string): void;
	expireEntryVersions(now: number): void;
}
