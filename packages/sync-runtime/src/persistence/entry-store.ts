import { toBlobRecord, type EntryRecord } from "../store/entry-record";
import type {
  EntryLookup,
  EntryOp,
  EntryQueryInput,
  EntryReads,
  EntryWrites,
  SyncEntryTables,
} from "../store/ports";
import type {
  CachedSyncBlobRow,
  DeferredSyncFile,
  PendingMutationBlockedReason,
  PendingMutationRow,
  SyncEntryRow,
  SyncProgressCounts,
} from "../store/records";
import { queryEntries as wasmQueryEntries, runEntryOp as wasmRunEntryOp } from "../bindings.js";

/**
 * Every entry operation of a sync store, decided in Rust. A store supplies
 * `readEntries` and `transactEntries` over its own tables and indexes.
 */
export abstract class EntryStore implements SyncEntryTables {
  abstract readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]>;
  abstract transactEntries(
    reads: EntryReads,
    decide: (entries: EntryRecord[][], blobHashes: (string | null)[]) => EntryWrites | null,
  ): Promise<boolean>;

  protected query<T>(input: EntryQueryInput): Promise<T> {
    return queryEntries(this, input);
  }

  protected run(op: EntryOp, blobs: readonly (CachedSyncBlobRow | null)[] = []): Promise<boolean> {
    return runEntryOp(this, op, blobs);
  }

  /** Release the remote paths of deferred moves. Hosts write the files in the same transaction. */
  protected async deferEntries(files: DeferredSyncFile[]): Promise<void> {
    await this.run({ defer: files });
  }

  getEntryById(entryId: string): Promise<SyncEntryRow | null> {
    return this.query({ entry: entryId });
  }

  getEntryByPath(path: string): Promise<SyncEntryRow | null> {
    return this.query({ entryAt: path });
  }

  /** Counts every record. Stores may answer from an index or a cached total. */
  countSyncProgress(): Promise<SyncProgressCounts> {
    return this.query("progress");
  }

  async upsertEntry(entry: SyncEntryRow, localPath = entry.path): Promise<void> {
    await this.run({ upsert: { entry, localPath } });
  }

  getDirtyEntryMutation(entryId: string): Promise<PendingMutationRow | null> {
    return this.query({ dirty: entryId });
  }

  listDirtyEntries(limit?: number, excludedEntryIds?: ReadonlySet<string>): Promise<PendingMutationRow[]> {
    return this.query({ pending: { limit: limit ?? null, exclude: [...(excludedEntryIds ?? [])] } });
  }

  listBlockedDirtyEntriesByReason(reason: PendingMutationBlockedReason): Promise<PendingMutationRow[]> {
    return this.query({ blocked: reason });
  }
}

/** Answers `input` from a store's records. */
export async function queryEntries<T>(tables: SyncEntryTables, input: EntryQueryInput): Promise<T> {
  return wasmQueryEntries(tables, input) as Promise<T>;
}

/** Runs one entry operation in a store transaction. The host keeps blob bytes. Rust selects which ones to write. */
export async function runEntryOp(
  tables: SyncEntryTables, op: EntryOp, blobs: readonly (CachedSyncBlobRow | null)[] = [],
): Promise<boolean> {
  return wasmRunEntryOp(tables, op, index => {
    const blob = blobs[index];
    if (!blob) throw new Error("Missing transaction blob");
    return toBlobRecord(blob);
  });
}

export { countEntryProgress } from "../bindings.js";
