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
  PendingMutationRow,
  SyncEntryRow,
  SyncProgressCounts,
} from "./records";
import { queryEntries, runEntryOp } from "../wasm/bindings.js";

// Match the fields consumed by Record::local, remote and has_pending.
const remotePaths = [
  "entryId",
  "remoteKnown",
  "remotePath",
  "remoteDeleted",
  "remoteUpdatedAt",
] as const;
const remote = [
  ...remotePaths,
  "remoteRevision",
  "remoteBlobId",
  "remoteHash",
  "remoteV3",
] as const;
const local = [
  "localKnown",
  "localPath",
  "localV3",
  "localBlobId",
  "localHash",
  "localDeleted",
  "localUpdatedAt",
  "localMtime",
  "localSize",
] as const;
// Only reconciliation needs to detect and validate v3 edit bases.
const v3BaseFields = ["baseV3", "baseRevision", "baseDeleted", "baseBlobId", "baseHash"] as const;
// These optional fields default to None in Rust. Keep V3 fields separate:
// a present but null revision must still fail validation.
const nullablePending = [
  "pendingMutationId",
  "pendingOp",
  "pendingStatus",
  "pendingBaseRevision",
  "pendingBaseBlobId",
  "pendingBaseHash",
  "pendingBlobId",
  "pendingHash",
  "pendingEncryptedMetadata",
  "pendingCreatedAt",
] as const;
const withoutPending: (keyof EntryRecord)[] = [
  ...remote,
  ...local,
  "dirty",
  "pendingV3",
  "pendingBaseV3",
];
const scanFields = {
  remotePaths: [...remotePaths],
  remote: [...remote],
  local: ["entryId", ...local],
  reconcile: [...withoutPending, ...nullablePending],
} satisfies Record<EntryScanFields, (keyof EntryRecord)[]>;

// Only collapse identical live sides. Preserve malformed and partial records
// for the full Rust decoder, including explicit null v3 fields.
function hasPairedContent(row: EntryRecord): boolean {
  if (
    typeof row.entryId !== "string" ||
    !Number.isSafeInteger(row.remoteRevision) ||
    row.dirty !== false ||
    row.pendingV3 !== undefined ||
    row.pendingBaseV3 !== undefined ||
    row.localKnown !== true ||
    row.remoteKnown !== true ||
    row.localDeleted !== false ||
    row.remoteDeleted !== false ||
    typeof row.localPath !== "string" ||
    row.localPath !== row.remotePath ||
    typeof row.localHash !== "string" ||
    row.localHash !== row.remoteHash ||
    row.localBlobId !== row.remoteBlobId ||
    !Number.isFinite(row.localMtime) ||
    !Number.isFinite(row.localSize) ||
    !Number.isFinite(row.remoteUpdatedAt) ||
    !Number.isFinite(row.localUpdatedAt)
  )
    return false;
  if (row.localV3 === undefined) return row.remoteV3 === undefined && row.baseV3 === undefined;
  if (
    !row.localV3 ||
    row.baseRevision !== row.remoteRevision ||
    row.baseDeleted !== false ||
    row.baseHash !== row.localHash ||
    row.baseBlobId !== row.localBlobId
  )
    return false;
  const v3 = JSON.stringify(row.localV3);
  // A malformed value like Infinity can stringify to the legacy null sentinel.
  return (
    v3?.startsWith("{") && v3 === JSON.stringify(row.remoteV3) && v3 === JSON.stringify(row.baseV3)
  );
}

function pair(row: EntryRecord) {
  return [
    row.entryId,
    row.localPath,
    row.remoteRevision,
    row.localHash,
    row.localBlobId,
    row.localMtime,
    row.localSize,
    row.localUpdatedAt,
    row.remoteUpdatedAt,
    row.localV3 ?? null,
  ];
}

/**
 * Every entry operation of a sync store, decided in Rust. A store supplies
 * indexed reads and transactions. Database stores page large scans in a single snapshot.
 */
export abstract class EntryStore implements SyncEntryTables {
  protected static readonly pageSize = 500;

  protected async forEachEntryPage(
    visit: (page: EntryRecord[], total: number) => void,
  ): Promise<void> {
    const [snapshot] = await this.readEntries(["all"]);
    if (!snapshot.length) return visit([], 0);
    const rows = snapshot
      .slice()
      .sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
    for (let i = 0; i < rows.length; i += EntryStore.pageSize) {
      visit(rows.slice(i, i + EntryStore.pageSize), rows.length);
    }
  }

  async scanEntries(
    fields: EntryScanFields,
    visit: (json: string, total: number) => void,
    paired = false,
  ): Promise<void> {
    return this.forEachEntryPage((rows, total) =>
      visit(this.encodePage(fields, rows, paired), total),
    );
  }

  protected encodePage(fields: EntryScanFields, rows: EntryRecord[], paired: boolean): string {
    // Keep the full projection for mixed pages, including partial edits.
    const compact =
      fields === "reconcile" &&
      rows.every((row) => !row.dirty && nullablePending.every((key) => row[key] == null));
    if (paired && compact && rows.length && rows.every(hasPairedContent)) {
      return JSON.stringify({ paired: rows.map(pair) });
    }
    const keys = compact ? withoutPending : scanFields[fields];
    // A JSON property list also filters nested fields. Preserve complete
    // revision objects for Rust to reject unexpected or conflicting data.
    const nested = rows.some(
      (r) =>
        r.remoteV3 !== undefined ||
        r.localV3 !== undefined ||
        r.pendingV3 !== undefined ||
        r.pendingBaseV3 !== undefined ||
        (fields === "reconcile" && r.baseV3 !== undefined),
    );
    if (!nested) return JSON.stringify(rows, keys);
    const projected = rows.map((row) => {
      const result: Record<string, unknown> = {};
      for (const key of keys) result[key] = row[key];
      if (fields === "reconcile" && row.baseV3 !== undefined) {
        for (const key of v3BaseFields) result[key] = row[key];
      }
      return result;
    });
    return JSON.stringify(projected);
  }

  abstract readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]>;
  abstract transactEntries(
    reads: EntryReads,
    decide: (entries: EntryRecord[][], blobHashes: (string | null)[]) => EntryWrites | null,
  ): Promise<boolean>;

  protected async query<T>(input: EntryQueryInput): Promise<T> {
    return queryEntries(this, input) as Promise<T>;
  }

  protected async run(
    op: EntryOp,
    blobs: readonly (CachedSyncBlobRow | null)[] = [],
  ): Promise<boolean> {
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

  listDirtyEntries(
    limit?: number,
    excludedEntryIds?: ReadonlySet<string>,
  ): Promise<PendingMutationRow[]> {
    return this.query({
      pending: { limit: limit ?? null, exclude: [...(excludedEntryIds ?? [])] },
    });
  }
}

export { countEntryProgress } from "../wasm/bindings.js";
