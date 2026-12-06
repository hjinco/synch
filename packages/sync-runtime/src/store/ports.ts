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
    SyncBlobStore,
    SyncStoreLifecycle {
  readonly textMerges: TextMergeJournal;
  /** Present on hosts offering device-specific file selection. */
  readonly deferredFiles?: DeferredSyncFileStore;
}
