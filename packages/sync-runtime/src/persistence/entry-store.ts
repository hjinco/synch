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
  LocalSyncEntryRow,
  MarkEntryDirtyOptions,
  PendingMutationBlockedReason,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncEntryRow,
  SyncProgressCounts,
  SyncReconcileEntryState,
} from "../store/records";
import { wasmRuntime } from "../wasm/runtime";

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

  getRemoteStateById(entryId: string): Promise<RemoteSyncEntryRow | null> {
    return this.query({ remote: entryId });
  }

  listRemoteStates(): Promise<RemoteSyncEntryRow[]> {
    return this.query("remotes");
  }

  async clearRemoteState(entryId: string): Promise<void> {
    await this.run({ clearRemote: entryId });
  }

  getLocalStateById(entryId: string): Promise<LocalSyncEntryRow | null> {
    return this.query({ local: entryId });
  }

  getLocalStateByPath(path: string): Promise<LocalSyncEntryRow | null> {
    return this.query({ localAt: path });
  }

  listLocalStates(): Promise<LocalSyncEntryRow[]> {
    return this.query("locals");
  }

  async clearLocalState(entryId: string): Promise<void> {
    await this.run({ clearLocal: entryId });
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

  async deleteEntry(entryId: string): Promise<void> {
    await this.run({ delete: entryId });
  }

  async markEntryDirty(mutation: PendingMutationRow, options: MarkEntryDirtyOptions = {}): Promise<void> {
    await this.run({ markDirty: { mutation, requireBaseBlob: !!options.requireBaseBlob } });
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

  listReconcileEntryStates(): Promise<SyncReconcileEntryState[]> {
    return this.query("reconcileStates");
  }
}

/** Answers `input` from a store's records. */
export async function queryEntries<T>(tables: SyncEntryTables, input: EntryQueryInput): Promise<T> {
  const query = new (wasmRuntime().EntryQuery)(input);
  try {
    return query.answer(await tables.readEntries(query.lookups())) as T;
  } finally {
    query.free();
  }
}

/** Runs one entry operation in a store transaction. The host keeps blob bytes. Rust selects which ones to write. */
export async function runEntryOp(
  tables: SyncEntryTables, op: EntryOp, blobs: readonly (CachedSyncBlobRow | null)[] = [],
): Promise<boolean> {
  const plan = new (wasmRuntime().EntryPlan)(op);
  try {
    return await tables.transactEntries(plan.reads(), (entries, hashes) => {
      const writes = plan.decide(entries, hashes);
      return writes && { ...writes, blobs: writes.blobs.map(index => toBlobRecord(blobs[index]!)) };
    });
  } finally {
    plan.free();
  }
}

/** Sync progress over records, for stores that recount them. */
export function countEntryProgress(records: EntryRecord[]): SyncProgressCounts {
  const query = new (wasmRuntime().EntryQuery)("progress");
  try {
    return query.answer([records]) as SyncProgressCounts;
  } finally {
    query.free();
  }
}
