import type {
  CachedSyncBlobRow,
  DeferredSyncFile,
  LocalSyncEntryRow,
  MarkEntryDirtyOptions,
  PendingMutationBlockedReason,
  PendingMutationRow,
  PullWriteIntent,
  RemoteSyncEntryRow,
  SyncConnection,
  SyncEntryRow,
  SyncEntryStateRow,
  SyncProgressCounts,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
} from "./records";
import type { BlobRecord, EntryRecord } from "./entry-record";

export interface SyncConnectionStore {
  readLocalVaultId(): Promise<string>;
  readSyncConnection(): Promise<SyncConnection | null>;
  writeSyncConnection(connection: SyncConnection): Promise<void>;
}

export interface SyncRemoteEntryStore {
  ensureEntry(entryId: string): Promise<void>;
  getRemoteStateById(entryId: string): Promise<RemoteSyncEntryRow | null>;
  getRemoteStateByPath(path: string): Promise<RemoteSyncEntryRow | null>;
  listRemoteStates(): Promise<RemoteSyncEntryRow[]>;
  applyRemoteState(entry: RemoteSyncEntryRow): Promise<void>;
  clearRemoteState(entryId: string): Promise<void>;
}

export interface SyncLocalEntryStore {
  getLocalStateById(entryId: string): Promise<LocalSyncEntryRow | null>;
  getLocalStateByPath(path: string): Promise<LocalSyncEntryRow | null>;
  listLocalStates(): Promise<LocalSyncEntryRow[]>;
  applyLocalState(entry: LocalSyncEntryRow): Promise<void>;
  clearLocalState(entryId: string): Promise<void>;
}

export interface SyncEntryStore {
  getEntryById(entryId: string): Promise<SyncEntryRow | null>;
  getEntryByPath(path: string): Promise<SyncEntryRow | null>;
  getEntryStateById(entryId: string): Promise<SyncEntryStateRow | null>;
  listEntries(): Promise<SyncEntryRow[]>;
  countSyncProgress(): Promise<SyncProgressCounts>;
  getOrCreateEntryId(path: string): Promise<string>;
  upsertEntry(entry: SyncEntryRow, localPath?: string): Promise<void>;
  deleteEntry(entryId: string): Promise<void>;
}

export interface SyncCursorStore {
  getCursor(): Promise<number>;
  setCursor(cursor: number): Promise<void>;
}

export interface SyncMutationStore {
  markEntryDirty(
    mutation: PendingMutationRow,
    options?: MarkEntryDirtyOptions,
  ): Promise<void>;
  replaceDirtyEntry(
    mutation: PendingMutationRow,
    options?: MarkEntryDirtyOptions,
  ): Promise<void>;
  getDirtyEntryMutation(entryId: string): Promise<PendingMutationRow | null>;
  /** Exclude owned entries before applying the limit, preserving queue order. */
  listDirtyEntries(limit?: number, excludedEntryIds?: ReadonlySet<string>): Promise<PendingMutationRow[]>;
  listBlockedDirtyEntriesByReason(
    reason: PendingMutationBlockedReason,
  ): Promise<PendingMutationRow[]>;
  updateDirtyEntry(mutation: PendingMutationRow): Promise<void>;
  unblockDirtyEntriesByReason(reason: PendingMutationBlockedReason): Promise<void>;
  clearDirtyEntryByMutationId(mutationId: string): Promise<void>;
  markEntryClean(entryId: string): Promise<void>;
}

export interface SyncReconcileStore {
  listReconcileEntryStates(): Promise<SyncReconcileEntryState[]>;
  applyReconcileEntryUpdates(updates: SyncReconcileEntryUpdate[]): Promise<void>;
}

/** How a store finds records. Each lookup yields zero or more records. */
export type EntryLookup =
  | { id: string }
  /** The record whose visible local path, `localPathKey`, is this one. */
  | { localPath: string }
  /** The record whose visible remote path, `remotePathKey`, is this one. */
  | { remotePath: string }
  | { mutationId: string }
  /** Status "pending", ordered by `pendingCreatedAt` and entry ID. Skip `exclude`, then apply `limit`. */
  | { pending: { limit: number | null; exclude: string[] } }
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

/** Rust's decision. `blobs` indexes the blobs supplied with the operation. */
export interface PlannedEntryWrites {
  remove: string[];
  put: EntryRecord[];
  blobs: number[];
  /** Change in sync progress counts, for stores that cache them. */
  progress: SyncProgressCounts;
}

/** Delete `remove`, then put `put` and `blobs`. A record may be in both when it releases a unique path. */
export interface EntryWrites extends Omit<PlannedEntryWrites, "blobs"> {
  blobs: BlobRecord[];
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

/** The two primitives a store implements. Rust decides every record. */
export interface SyncEntryTables {
  readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]>;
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

export interface PushEntryWrite {
  expected: SyncEntryStateRow | null;
  next: SyncEntryStateRow;
  blob: CachedSyncBlobRow | null;
}

export interface SyncPushAcceptanceStore {
  /** Return one snapshot per requested ID, in order. */
  readPushEntries(ids: string[]): Promise<(SyncEntryStateRow | null)[]>;
  /** Atomically check all snapshots and write entries and blobs. Return false without writing on mismatch. */
  commitPushEntries(writes: readonly PushEntryWrite[]): Promise<boolean>;
}

export interface SyncStoreLifecycle {
  close(): Promise<void>;
}

export interface DeferredSyncFileStore {
  get(entryId: string): Promise<DeferredSyncFile | undefined>;
  getMany(entryIds: string[]): Promise<(DeferredSyncFile | undefined)[]>;
  list(): Promise<DeferredSyncFile[]>;
  /** Atomically record the deferral and release any vacated remote path claim. */
  put(files: DeferredSyncFile[]): Promise<void>;
  remove(entryIds: string[]): Promise<void>;
}

export interface TextMergeJournal {
  get(entryId: string): Promise<PullWriteIntent | undefined>;
  listEntryIds(): Promise<string[]>;
  put(intent: PullWriteIntent): Promise<void>;
  remove(entryId: string): Promise<void>;
}

export interface SyncStore
  extends SyncConnectionStore,
    SyncRemoteEntryStore,
    SyncLocalEntryStore,
    SyncEntryStore,
    SyncCursorStore,
    SyncMutationStore,
    SyncPushAcceptanceStore,
    SyncReconcileStore,
    SyncEntryTables,
    SyncBlobStore,
    SyncStoreLifecycle {
  readonly textMerges: TextMergeJournal;
  /** Present on hosts offering device-specific file selection. */
  readonly deferredFiles?: DeferredSyncFileStore;
}
