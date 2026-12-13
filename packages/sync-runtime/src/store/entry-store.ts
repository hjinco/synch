import type { EntryRecord } from "./entry-record";
import type {
  EntryLookup,
  EntryOp,
  EntryQueryInput,
  EntryReads,
  EntryScanFields,
  EntryWrites,
  SyncEntryTables,
} from "./ports";
import type {
  CachedSyncBlobRow,
  DeferredSyncFile,
  PendingMutationBlockedReason,
  PendingMutationRow,
  SyncEntryRow,
  SyncProgressCounts,
} from "./records";
import { queryEntries, runEntryOp } from "../wasm/bindings.js";

// Match the fields consumed by Record::local, remote and has_pending.
// Never serialize base snapshots, duplicate index keys or legacy data here.
const remotePaths = ["entryId", "remoteKnown", "remotePath", "remoteDeleted", "remoteUpdatedAt"] as const;
const remote = [...remotePaths, "remoteRevision", "remoteBlobId", "remoteHash"] as const;
const local = [
  "localKnown", "localPath", "localBlobId", "localHash", "localDeleted", "localUpdatedAt", "localMtime", "localSize",
] as const;
const scanFields = {
  remotePaths: [...remotePaths],
  remote: [...remote],
  local: ["entryId", ...local],
  reconcile: [
    ...remote, ...local, "dirty", "pendingMutationId", "pendingOp", "pendingStatus", "pendingBaseRevision",
    "pendingBlobId", "pendingHash", "pendingEncryptedMetadata", "pendingCreatedAt",
  ],
} satisfies Record<EntryScanFields, (keyof EntryRecord)[]>;

/**
 * Every entry operation of a sync store, decided in Rust. A store supplies
 * indexed reads and transactions. Database stores page large scans in a single snapshot.
 */
export abstract class EntryStore implements SyncEntryTables {
  protected static readonly pageSize = 500;

  protected async forEachEntryPage(visit: (page: EntryRecord[], total: number) => void): Promise<void> {
    const [snapshot] = await this.readEntries(["all"]);
    if (!snapshot.length) return visit([], 0);
    const rows = snapshot.slice().sort((a, b) => a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0);
    for (let i = 0; i < rows.length; i += EntryStore.pageSize) {
      visit(rows.slice(i, i + EntryStore.pageSize), rows.length);
    }
  }

  async scanEntries(fields: EntryScanFields, visit: (json: string, total: number) => void): Promise<void> {
    return this.forEachEntryPage((rows, total) => visit(JSON.stringify(rows, scanFields[fields]), total));
  }

  abstract readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]>;
  abstract transactEntries(
    reads: EntryReads,
    decide: (entries: EntryRecord[][], blobHashes: (string | null)[]) => EntryWrites | null,
  ): Promise<boolean>;

  protected async query<T>(input: EntryQueryInput): Promise<T> {
    return queryEntries(this, input) as Promise<T>;
  }

  protected async run(op: EntryOp, blobs: readonly (CachedSyncBlobRow | null)[] = []): Promise<boolean> {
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

export { countEntryProgress } from "../wasm/bindings.js";
