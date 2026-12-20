import type {
  DeletedEntryPageCursor,
  EntryStatePageCursor,
  EntryVersionPageCursor,
} from "../../domain/replication/types";
import type {
  EntryVersionRecord,
  CurrentEntry,
  CommittedEntry,
  MutationHead,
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
  listDeletedEntries(
    before: DeletedEntryPageCursor | null,
    now: number,
    limit: number,
  ): DeletedEntry[];
  readMutationHeads(entryIds: readonly string[]): MutationHead[];
  readEntries(entryIds: readonly string[]): CurrentEntry[];
  readEntry(entryId: string): CurrentEntry | null;
  upsertEntry(input: CommittedEntry): void;
  updateMetadata(input: CommittedEntry): void;
}

/** Listing filters before pagination. The restore decision checks the stored expiry at request time. */
export interface EntryVersionStore {
  listEntryVersions(
    entryId: string,
    before: EntryVersionPageCursor | null,
    now: number,
    limit: number,
  ): EntryVersionSummary[];
  readRestoreSource(entryId: string, versionId: string): RestoreSource | null;
  /** Ignore an occupied capture bucket. A conflicting version ID is an error. */
  insertEntryVersion(input: EntryVersionRecord): boolean;
  hasRestorableHistory(entryId: string, now: number): boolean;
  /** Manual purge must release blob references in the same transaction first. */
  deleteEntryVersions(entryId: string): void;
  expireEntryVersions(now: number, limit?: number): void;
}
