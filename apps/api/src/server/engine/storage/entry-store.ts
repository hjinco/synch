import type { DeletedEntryPageCursor, EntryStatePageCursor, EntryVersionPageCursor } from "../entries/types";
import type {
	InsertEntryVersionInput,
	MutationEntrySnapshot,
	UpsertEntryInput,
} from "./entry-writes";
import type {
	CurrentEntryRow,
	DeletedEntryListRow,
	EntryStateRow,
	EntryVersionListRow,
	EntryVersionRow,
} from "./models";

export interface EntryStore {
	listEntryStates(
		sinceCursor: number,
		targetCursor: number,
		after: EntryStatePageCursor | null,
		limit: number,
		entryIds?: readonly string[],
	): EntryStateRow[];
	countEntryStates(sinceCursor: number, targetCursor: number, entryIds?: readonly string[]): number;
	listDeletedEntries(
		before: DeletedEntryPageCursor | null,
		now: number,
		limit: number,
	): DeletedEntryListRow[];
	readEntry(entryId: string): CurrentEntryRow | null;
	readMutationEntry(entryId: string): MutationEntrySnapshot | null;
	upsertEntry(input: UpsertEntryInput): void;
}

/** History is readable only while its persisted expiresAt is strictly greater than now. */
export interface EntryVersionStore {
	listEntryVersions(
		entryId: string,
		before: EntryVersionPageCursor | null,
		now: number,
		limit: number,
	): EntryVersionListRow[];
	readEntryVersion(
		entryId: string,
		versionId: string,
		now: number,
	): EntryVersionRow | null;
	insertEntryVersion(input: InsertEntryVersionInput): boolean;
	hasRestorableHistory(entryId: string, now: number): boolean;
	listBlobIds(entryId: string): string[];
	deleteEntryVersions(entryId: string): void;
	expireEntryVersions(now: number): void;
}
