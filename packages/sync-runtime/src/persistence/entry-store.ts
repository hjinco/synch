import { toBlobRecord, type EntryRecord } from "../store/entry-record";
import type {
  EntryLookup,
  EntryOp,
  EntryQueryInput,
  EntryReads,
  EntryWrites,
  PushEntryWrite,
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
  SyncEntryStateRow,
  SyncProgressCounts,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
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

  protected async query<T>(input: EntryQueryInput): Promise<T> {
    const query = new (wasmRuntime().EntryQuery)(input);
    try {
      return query.answer(await this.readEntries(query.lookups())) as T;
    } finally {
      query.free();
    }
  }

  /** The host keeps blob bytes. Rust selects which ones to write. */
  protected async run(op: EntryOp, blobs: readonly (CachedSyncBlobRow | null)[] = []): Promise<boolean> {
    const plan = new (wasmRuntime().EntryPlan)(op);
    try {
      return await this.transactEntries(plan.reads(), (entries, hashes) => {
        const writes = plan.decide(entries, hashes);
        return writes && { ...writes, blobs: writes.blobs.map(index => toBlobRecord(blobs[index]!)) };
      });
    } finally {
      plan.free();
    }
  }

  /** Release the remote paths of deferred moves. Hosts write the files in the same transaction. */
  protected async deferEntries(files: DeferredSyncFile[]): Promise<void> {
    await this.run({ defer: files });
  }

  async ensureEntry(entryId: string): Promise<void> {
    await this.run({ ensure: entryId });
  }

  getRemoteStateById(entryId: string): Promise<RemoteSyncEntryRow | null> {
    return this.query({ remote: entryId });
  }

  getRemoteStateByPath(path: string): Promise<RemoteSyncEntryRow | null> {
    return this.query({ remoteAt: path });
  }

  listRemoteStates(): Promise<RemoteSyncEntryRow[]> {
    return this.query("remotes");
  }

  async applyRemoteState(entry: RemoteSyncEntryRow): Promise<void> {
    await this.run({ applyRemote: entry });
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

  async applyLocalState(entry: LocalSyncEntryRow): Promise<void> {
    await this.run({ applyLocal: entry });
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

  getEntryStateById(entryId: string): Promise<SyncEntryStateRow | null> {
    return this.query({ state: entryId });
  }

  listEntries(): Promise<SyncEntryRow[]> {
    return this.query("entries");
  }

  /** Counts every record. Stores may answer from an index or a cached total. */
  countSyncProgress(): Promise<SyncProgressCounts> {
    return this.query("progress");
  }

  async getOrCreateEntryId(path: string): Promise<string> {
    return (await this.getEntryByPath(path))?.entryId ?? crypto.randomUUID();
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

  async replaceDirtyEntry(mutation: PendingMutationRow, options: MarkEntryDirtyOptions = {}): Promise<void> {
    await this.markEntryDirty(mutation, options);
  }

  async updateDirtyEntry(mutation: PendingMutationRow): Promise<void> {
    await this.markEntryDirty(mutation);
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

  async unblockDirtyEntriesByReason(reason: PendingMutationBlockedReason): Promise<void> {
    await this.run({ unblock: reason });
  }

  async clearDirtyEntryByMutationId(mutationId: string): Promise<void> {
    await this.run({ clearMutation: mutationId });
  }

  async markEntryClean(entryId: string): Promise<void> {
    await this.run({ markClean: entryId });
  }

  listReconcileEntryStates(): Promise<SyncReconcileEntryState[]> {
    return this.query("reconcileStates");
  }

  async applyReconcileEntryUpdates(updates: SyncReconcileEntryUpdate[]): Promise<void> {
    if (updates.length) await this.run({ reconcile: updates });
  }

  readPushEntries(ids: string[]): Promise<(SyncEntryStateRow | null)[]> {
    return this.query({ states: ids });
  }

  commitPushEntries(writes: readonly PushEntryWrite[]): Promise<boolean> {
    const op = writes.map(({ expected, next, blob }) => ({ expected, next, blob: !!blob }));
    return this.run({ commitPush: op }, writes.map(write => write.blob));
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
