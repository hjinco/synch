import type {
  CachedSyncBlobRow,
  DeferredSyncFile,
  LocalSyncEntryRow,
  PendingMutationBlockedReason,
  PendingMutationRow,
  PullWriteIntent,
  RemoteSyncEntryRow,
  SyncConnection,
  SyncEntryRow,
  SyncEntryStateRow,
  SyncProgressCounts,
  SyncReconcileEntryUpdate,
} from "./records";
import type { BlobRecord, EntryRecord } from "./entry-record";

export interface SyncConnectionStore {
  readLocalVaultId(): Promise<string>;
  readSyncConnection(): Promise<SyncConnection | null>;
  writeSyncConnection(connection: SyncConnection): Promise<void>;
}

export interface SyncEntryStore {
  getEntryById(entryId: string): Promise<SyncEntryRow | null>;
  getEntryByPath(path: string): Promise<SyncEntryRow | null>;
  countSyncProgress(): Promise<SyncProgressCounts>;
  upsertEntry(entry: SyncEntryRow, localPath?: string): Promise<void>;
}

export interface SyncCursorStore {
  getCursor(): Promise<number>;
  setCursor(cursor: number): Promise<void>;
}

export interface SyncMutationStore {
  getDirtyEntryMutation(entryId: string): Promise<PendingMutationRow | null>;
  /** Exclude owned entries before applying the limit, preserving queue order. */
  listDirtyEntries(limit?: number, excludedEntryIds?: ReadonlySet<string>): Promise<PendingMutationRow[]>;
  listBlockedDirtyEntriesByReason(
    reason: PendingMutationBlockedReason,
  ): Promise<PendingMutationRow[]>;
}

/** How a store finds records. Each lookup yields zero or more records. */
export type EntryLookup =
  | { id: string }
  /** The record whose visible local path, `localPathKey`, is this one. */
  | { localPath: string }
  /** The record whose visible remote path, `remotePathKey`, is this one. */
  | { remotePath: string }
  | { mutationId: string }
  /** V3 remote revisions ahead of their installed base, ordered by entry ID. */
  | { installing: { after: string; limit: number } }
  /** Status "pending", ordered by `pendingCreatedAt` and entry ID. Skip `exclude`, then apply `limit`. */
  | { pending: { limit: number | null; exclude: string[] } }
  /** Page v2 size warnings in pending order, including records that predate reasons. */
  | { sizeBlocked: { limit: number; exclude: string[] } }
  /** Status "blocked" with this `pendingBlockedReason`. */
  | { blocked: PendingMutationBlockedReason }
  | "all";

export interface EntryReads {
  /** The operation's name, such as "commitPush", for diagnostics. Stores ignore it. */
  op: string;
  entries: EntryLookup[];
  /** Blobs whose hash the transaction checks. */
  blobs: string[];
}

/** Delete `remove`, then put `put` and `blobs`. A record may be in both when it releases a unique path. */
export interface EntryWrites {
  retireUploads?: [entryId: string, mutation: string][];
  remove: string[];
  put: EntryRecord[];
  blobs: BlobRecord[];
  /** Change in sync progress counts, for stores that cache them. */
  progress: SyncProgressCounts;
}

export type EntryOp =
  | { reconcile: SyncReconcileEntryUpdate[] }
  | { commitPush: { expected: SyncEntryStateRow | null; next: SyncEntryStateRow; blob: boolean }[] }
  | { ensure: string }
  | { applyRemote: RemoteSyncEntryRow }
  | { clearRemote: string }
  | { applyLocal: LocalSyncEntryRow }
  | { clearLocal: string }
  | { upsert: { entry: SyncEntryRow; localPath: string | null } }
  | { delete: string }
  | { markDirty: { mutation: PendingMutationRow; requireBaseBlob: boolean } }
  | { unblock: PendingMutationBlockedReason }
  | { clearMutation: string }
  | { markClean: string }
  | { defer: DeferredSyncFile[] };

export type EntryQueryInput =
  | { remote: string } | { remoteAt: string } | "remotes"
  | { local: string } | { localAt: string } | "locals"
  | { entry: string } | { entryAt: string } | "entries"
  | { state: string } | { states: string[] }
  | { dirty: string } | { pending: { limit: number | null; exclude: string[] } }
  | { blocked: PendingMutationBlockedReason }
  | "reconcileStates" | "progress";

export type EntryScanFields = "reconcile" | "local" | "remote" | "remotePaths";

/** Rust decides every record. */
export interface SyncEntryTables {
  readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]>;
  /** Deliver projected pages in primary key order from one snapshot with a fixed total.
   * Call visit synchronously for each page, including one empty page for an empty snapshot.
   * A compatible Wasm reader can opt into paired local/remote rows for reconciliation.
   * Stores may always send ordinary record arrays. */
  scanEntries(fields: EntryScanFields, visit: (json: string, total: number) => void, paired?: boolean): Promise<void>;
  /**
   * Atomically read the records and blob hashes, call `decide` synchronously and apply its writes.
   * Rows follow the order of `reads`. A missing blob is `null`. Throwing from `decide` aborts.
   * Returns false without writing when `decide` returns null.
   */
  transactEntries(
    reads: EntryReads,
    decide: (entries: EntryRecord[][], blobHashes: (string | null)[]) => EntryWrites | null,
  ): Promise<boolean>;
}

export interface SyncBlobStore {
  getBlob(blobId: string): Promise<CachedSyncBlobRow | null>;
  putBlob(blob: CachedSyncBlobRow): Promise<void>;
}

export interface SyncStoreLifecycle {
  close(): Promise<void>;
}

export interface DeferredSyncFileStore {
  get(entryId: string): Promise<DeferredSyncFile | undefined>;
  getMany(entryIds: string[]): Promise<(DeferredSyncFile | undefined)[]>;
  list(): Promise<DeferredSyncFile[]>;
  /** V3 keeps the installed source for verification. V2 releases vacated remote paths atomically. */
  put(files: DeferredSyncFile[], preserveSource?: boolean): Promise<void>;
  remove(entryIds: string[]): Promise<void>;
}

export interface FileWriteJournal {
  get(entryId: string): Promise<PullWriteIntent | undefined>;
  listEntryIds(): Promise<string[]>;
  put(intent: PullWriteIntent): Promise<void>;
  remove(entryId: string): Promise<void>;
}

/** Scratch objects are scoped to one plan. Pages and manifests reserve an ID
 * but do not participate in length + SHA-256 block lookups. */
export interface PlanObject {
  id: string;
  fingerprint?: string;
  verified?: boolean;
}

export interface PlanIndex {
  isEmpty(): Promise<boolean>;
  find(fingerprint: string): Promise<PlanObject | null>;
  reserve(objects: PlanObject[]): Promise<void>;
}

/** Private metadata for one upload. No paths, keys or file contents. */
export interface PlanScratch extends PlanIndex {
  rememberPage(id: string, records: Uint8Array): Promise<void>;
  loadPage(id: string): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface SyncStore
  extends SyncConnectionStore,
    SyncEntryStore,
    SyncCursorStore,
    SyncMutationStore,
    SyncEntryTables,
    SyncBlobStore,
    SyncStoreLifecycle {
  /** Bounded per-mutation records. Entry replacement must retire the old journal atomically. */
  readUploadPart(entryId: string, mutation: string, part: string): Promise<string | null>;
  writeUploadPart(entryId: string, mutation: string, part: string, expected: string | null, value: string): Promise<boolean>;
  openPlanScratch?(): Promise<PlanScratch>;
  withPlanIndex?<T>(work: (index: PlanIndex) => Promise<T>): Promise<T>;
  readonly fileWriteJournal: FileWriteJournal;
  /** Present on hosts offering device-specific file selection. */
  readonly deferredFiles?: DeferredSyncFileStore;
}
