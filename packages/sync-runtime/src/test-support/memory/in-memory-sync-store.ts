import { matchesEntrySnapshot, normalizePendingMutation, toEntryRecord, toEntryStateRow } from "../../store/entry-record";
import { applyReconcileEntryUpdates } from "../../persistence/reconcile";
import type {
  BaseSyncEntryRow,
  CachedSyncBlobRow,
  DeferredSyncFile,
  LocalSyncEntryRow,
  MarkEntryDirtyOptions,
  PendingMutationBlockedReason,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncConnection,
  SyncEntryRow,
  SyncEntryStateRow,
  SyncProgressCounts,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
  PullWriteIntent,
} from "../../store/records";
import type { EntryReads, PushEntryWrite, DeferredSyncFileStore, SyncStore, TextMergeJournal } from "../../store/ports";

type EntryState = SyncEntryStateRow;

type TestSyncEntryInput = Omit<SyncEntryRow, "localMtime" | "localSize"> &
  Partial<Pick<SyncEntryRow, "localMtime" | "localSize">>;

export class InMemorySyncStore implements SyncStore {
  private connection: SyncConnection | null = null;
  private readonly entries = new Map<string, EntryState>();
  private readonly deferred = new Map<string, DeferredSyncFile>();
  private readonly mergeIntents = new Map<string, PullWriteIntent>();
  readonly textMerges: TextMergeJournal = {
    get: async (id) => structuredClone(this.mergeIntents.get(id)),
    listEntryIds: async () => [...this.mergeIntents.keys()],
    put: async (intent) => { this.mergeIntents.set(intent.entryId, structuredClone(intent)); },
    remove: async (id) => { this.mergeIntents.delete(id); },
  };
  readonly deferredFiles: DeferredSyncFileStore = {
    get: async (id) => this.deferred.get(id),
    getMany: async (ids) => ids.map((id) => this.deferred.get(id)),
    list: async () => [...this.deferred.values()].map((file) => ({ ...file })),
    put: async (files) => {
      for (const file of files) {
        const remote = this.entries.get(file.entryId)?.remote;
        if (remote && remote.path !== file.path && remote.revision < file.revision) remote.path = null;
        this.deferred.set(file.entryId, { ...file });
      }
    },
    remove: async (ids) => { for (const id of ids) this.deferred.delete(id); },
  };
  private readonly blobs = new Map<string, CachedSyncBlobRow>();

  constructor(private readonly localVaultId: string = crypto.randomUUID()) {
    this.connection = {
      localVaultId,
      remoteVaultId: "vault-1",
      lastPulledCursor: 0,
    };
  }

  async readLocalVaultId(): Promise<string> {
    return this.localVaultId;
  }

  async readSyncConnection(): Promise<SyncConnection | null> {
    return this.connection ? { ...this.connection } : null;
  }

  async writeSyncConnection(connection: SyncConnection): Promise<void> {
    const localVaultId = connection.localVaultId.trim();
    const remoteVaultId = connection.remoteVaultId.trim();
    if (!localVaultId || !remoteVaultId) {
      throw new Error("Local and remote vault IDs are required.");
    }
    if (localVaultId !== this.localVaultId) {
      throw new Error("Local sync store belongs to a different local vault.");
    }
    this.connection = {
      localVaultId,
      remoteVaultId,
      lastPulledCursor: connection.lastPulledCursor,
    };
  }

  async ensureEntry(entryId: string): Promise<void> {
    this.getOrCreateEntry(entryId);
  }

  async getRemoteStateById(entryId: string): Promise<RemoteSyncEntryRow | null> {
    return cloneRemote(this.entries.get(entryId)?.remote ?? null);
  }

  async getRemoteStateByPath(path: string): Promise<RemoteSyncEntryRow | null> {
    const state = this.findByVisibleRemotePath(path);
    return cloneRemote(state?.remote ?? null);
  }

  async listRemoteStates(): Promise<RemoteSyncEntryRow[]> {
    return sortRows(
      [...this.entries.values()].flatMap((state) =>
        state.remote ? [{ ...state.remote }] : [],
      ),
    );
  }

  async applyRemoteState(entry: RemoteSyncEntryRow): Promise<void> {
    const state = this.getOrCreateEntry(entry.entryId);
    state.remote = cloneRemote(entry);
    if (!state.dirty) {
      state.base = remoteToBase(entry);
    }
  }

  async clearRemoteState(entryId: string): Promise<void> {
    const state = this.entries.get(entryId);
    if (!state) return;
    state.remote = null;
    if (!state.local && !state.dirty) this.entries.delete(entryId);
  }

  async getLocalStateById(entryId: string): Promise<LocalSyncEntryRow | null> {
    return cloneLocal(this.entries.get(entryId)?.local ?? null);
  }

  async getLocalStateByPath(path: string): Promise<LocalSyncEntryRow | null> {
    const state = this.findByVisibleLocalPath(path);
    return cloneLocal(state?.local ?? null);
  }

  async listLocalStates(): Promise<LocalSyncEntryRow[]> {
    return sortRows(
      [...this.entries.values()].flatMap((state) =>
        state.local ? [{ ...state.local }] : [],
      ),
    );
  }

  async applyLocalState(entry: LocalSyncEntryRow): Promise<void> {
    this.getOrCreateEntry(entry.entryId).local = cloneLocal(entry);
  }

  async clearLocalState(entryId: string): Promise<void> {
    const state = this.entries.get(entryId);
    if (!state) return;
    state.local = null;
    if (!state.remote && !state.dirty) this.entries.delete(entryId);
  }

  async getEntryById(entryId: string): Promise<SyncEntryRow | null> {
    const state = this.entries.get(entryId);
    return state ? toCombinedEntry(state) : null;
  }

  async getEntryByPath(path: string): Promise<SyncEntryRow | null> {
    const local = this.findByVisibleLocalPath(path);
    if (local) return toCombinedEntry(local);
    const remote = this.findByVisibleRemotePath(path);
    if (!remote || (remote.local && remote.local.path !== path)) return null;
    return toCombinedEntry(remote);
  }

  async getEntryStateById(entryId: string): Promise<SyncEntryStateRow | null> {
    return this.snapshot(entryId);
  }

  async listEntries(): Promise<SyncEntryRow[]> {
    return sortRows(
      [...this.entries.values()]
        .map(toCombinedEntry)
        .filter((entry): entry is SyncEntryRow => entry !== null),
    );
  }

  async countSyncProgress(): Promise<SyncProgressCounts> {
    let completedEntries = 0;
    let totalEntries = 0;
    for (const state of this.entries.values()) {
      const deleted = state.local?.deleted ?? state.remote?.deleted ?? true;
      if (!state.dirty && deleted) continue;
      totalEntries += 1;
      if (state.remote && state.remote.revision > 0 && !state.dirty) {
        completedEntries += 1;
      }
    }
    return { completedEntries, totalEntries };
  }

  async getOrCreateEntryId(path: string): Promise<string> {
    return (await this.getEntryByPath(path))?.entryId ?? crypto.randomUUID();
  }

  async upsertEntry(entry: TestSyncEntryInput, localPath = entry.path): Promise<void> {
    this.entries.set(entry.entryId, {
      entryId: entry.entryId,
      remote: {
        entryId: entry.entryId,
        path: entry.path,
        revision: entry.revision,
        blobId: entry.blobId,
        hash: entry.hash,
        deleted: entry.deleted,
        updatedAt: entry.updatedAt,
      },
      base: {
        entryId: entry.entryId,
        path: entry.path,
        revision: entry.revision,
        blobId: entry.blobId,
        hash: entry.hash,
        deleted: entry.deleted,
      },
      local: {
        entryId: entry.entryId,
        path: localPath,
        blobId: entry.blobId,
        hash: entry.hash,
        deleted: entry.deleted,
        updatedAt: entry.updatedAt,
        localMtime: entry.localMtime ?? null,
        localSize: entry.localSize ?? null,
      },
      dirty: null,
    });
  }

  async deleteEntry(entryId: string): Promise<void> {
    this.entries.delete(entryId);
  }

  async getCursor(): Promise<number> {
    return this.connection?.lastPulledCursor ?? 0;
  }

  async setCursor(cursor: number): Promise<void> {
    if (!this.connection) throw new Error("Sync connection is not initialized.");
    this.connection = { ...this.connection, lastPulledCursor: cursor };
  }

  async markEntryDirty(
    mutation: PendingMutationRow,
    options: MarkEntryDirtyOptions = {},
  ): Promise<void> {
    const normalized = normalizePendingMutation(mutation);
    if (options.requireBaseBlob) this.assertRequiredBaseBlob(normalized);
    const state = this.getOrCreateEntry(mutation.entryId);
    state.dirty = normalized;
    state.base = {
      entryId: state.entryId,
      path: state.remote?.path ?? state.base.path,
      revision: normalized.baseRevision,
      blobId: normalized.baseBlobId ?? null,
      hash: normalized.baseHash ?? null,
      deleted: state.remote?.deleted ?? state.base.deleted,
    };
  }

  async replaceDirtyEntry(
    mutation: PendingMutationRow,
    options: MarkEntryDirtyOptions = {},
  ): Promise<void> {
    await this.markEntryDirty(mutation, options);
  }

  async getDirtyEntryMutation(entryId: string): Promise<PendingMutationRow | null> {
    return cloneMutation(this.entries.get(entryId)?.dirty ?? null);
  }

  async listDirtyEntries(limit?: number, excludedEntryIds?: ReadonlySet<string>): Promise<PendingMutationRow[]> {
    const mutations = [...this.entries.values()]
      .flatMap((state) =>
        !excludedEntryIds?.has(state.entryId) && state.dirty && (state.dirty.status ?? "pending") === "pending"
          ? [cloneMutation(state.dirty)]
          : [],
      )
      .sort((left, right) =>
        left.createdAt !== right.createdAt
          ? left.createdAt - right.createdAt
          : left.entryId.localeCompare(right.entryId),
      );
    return limit === undefined ? mutations : mutations.slice(0, limit);
  }

  async listBlockedDirtyEntriesByReason(
    reason: PendingMutationBlockedReason,
  ): Promise<PendingMutationRow[]> {
    return [...this.entries.values()].flatMap((state) =>
      state.dirty?.status === "blocked" && state.dirty.blockedReason === reason
        ? [cloneMutation(state.dirty)]
        : [],
    );
  }

  async updateDirtyEntry(mutation: PendingMutationRow): Promise<void> {
    await this.markEntryDirty(mutation);
  }

  async unblockDirtyEntriesByReason(reason: PendingMutationBlockedReason): Promise<void> {
    for (const state of this.entries.values()) {
      if (state.dirty?.status !== "blocked" || state.dirty.blockedReason !== reason) {
        continue;
      }
      state.dirty = {
        ...state.dirty,
        status: "pending",
        blockedReason: null,
        blockedEncryptedSizeBytes: null,
        blockedMaxFileSizeBytes: null,
      };
    }
  }

  async clearDirtyEntryByMutationId(mutationId: string): Promise<void> {
    for (const state of this.entries.values()) {
      if (state.dirty?.mutationId === mutationId) {
        state.dirty = null;
        return;
      }
    }
  }

  async markEntryClean(entryId: string): Promise<void> {
    const state = this.entries.get(entryId);
    if (state) state.dirty = null;
  }

  async listReconcileEntryStates(): Promise<SyncReconcileEntryState[]> {
    return [...this.entries.values()].map((state) => ({
      entryId: state.entryId,
      remote: cloneRemote(state.remote),
      local: cloneLocal(state.local),
      dirty: cloneMutation(state.dirty),
    }));
  }

  async applyReconcileEntryUpdates(updates: SyncReconcileEntryUpdate[]): Promise<void> {
    await applyReconcileEntryUpdates(this, updates);
  }

  // Records round-trip through the persisted layout, as in the database stores.
  async transactEntries(reads: EntryReads, decide: Parameters<SyncStore["transactEntries"]>[1]): Promise<void> {
    const { remove, put } = decide(
      reads.entries.map((id) => this.entries.has(id) ? toEntryRecord(this.snapshot(id)!) : null),
      reads.blobs.map((id) => this.blobs.get(id)?.hash ?? null),
    );
    for (const id of remove) this.entries.delete(id);
    for (const row of put) this.entries.set(row.entryId, toEntryStateRow(row));
  }

  async getBlob(blobId: string): Promise<CachedSyncBlobRow | null> {
    return cloneBlob(this.blobs.get(blobId) ?? null);
  }

  async putBlob(blob: CachedSyncBlobRow): Promise<void> {
    this.blobs.set(blob.blobId, cloneBlob(blob));
  }

  async readPushEntries(ids: string[]) {
    return ids.map(id => this.snapshot(id));
  }

  private snapshot(id: string) {
    const state = this.entries.get(id);
    return state ? cloneEntryState(state) : null;
  }

  async commitPushEntries(writes: readonly PushEntryWrite[]): Promise<boolean> {
    if (writes.some(({ next, expected }) => !matchesEntrySnapshot(this.snapshot(next.entryId), expected))) return false;
    for (const { next, blob } of writes) {
      this.entries.set(next.entryId, cloneEntryState(next));
      if (blob) this.blobs.set(blob.blobId, cloneBlob(blob));
    }
    return true;
  }

  async close(): Promise<void> {}

  private getOrCreateEntry(entryId: string): EntryState {
    const existing = this.entries.get(entryId);
    if (existing) return existing;
    const created: EntryState = {
      entryId,
      remote: null,
      base: {
        entryId,
        path: null,
        revision: 0,
        blobId: null,
        hash: null,
        deleted: true,
      },
      local: null,
      dirty: null,
    };
    this.entries.set(entryId, created);
    return created;
  }

  private findByVisibleRemotePath(path: string): EntryState | null {
    return (
      [...this.entries.values()].find(
        (state) => state.remote?.path === path && !state.remote.deleted,
      ) ?? null
    );
  }

  private findByVisibleLocalPath(path: string): EntryState | null {
    return (
      [...this.entries.values()].find(
        (state) => state.local?.path === path && !state.local.deleted,
      ) ?? null
    );
  }

  private assertRequiredBaseBlob(mutation: Required<PendingMutationRow>): void {
    if (!mutation.baseBlobId || !mutation.baseHash) return;
    const blob = this.blobs.get(mutation.baseBlobId);
    if (!blob || blob.hash !== mutation.baseHash) {
      throw new Error(
        `Dirty entry ${mutation.entryId} requires cached base blob ${mutation.baseBlobId}.`,
      );
    }
  }
}

export function createTestSyncStore(localVaultId?: string): InMemorySyncStore {
  return new InMemorySyncStore(localVaultId);
}

function toCombinedEntry(state: EntryState): SyncEntryRow | null {
  const source = state.local ?? state.remote;
  if (!source) return null;
  return {
    entryId: state.entryId,
    path: source.path,
    revision: state.remote?.revision ?? 0,
    blobId: source.blobId,
    hash: source.hash,
    deleted: source.deleted,
    updatedAt: source.updatedAt,
    localMtime: state.local?.localMtime ?? null,
    localSize: state.local?.localSize ?? null,
  };
}

function cloneEntryState(state: EntryState): SyncEntryStateRow {
  return {
    entryId: state.entryId,
    remote: cloneRemote(state.remote),
    base: { ...state.base },
    local: cloneLocal(state.local),
    dirty: cloneMutation(state.dirty),
  };
}

function remoteToBase(remote: RemoteSyncEntryRow): BaseSyncEntryRow {
  return {
    entryId: remote.entryId,
    path: remote.path,
    revision: remote.revision,
    blobId: remote.blobId,
    hash: remote.hash,
    deleted: remote.deleted,
  };
}

function cloneRemote(entry: RemoteSyncEntryRow | null): RemoteSyncEntryRow | null {
  return entry ? { ...entry } : null;
}

function cloneLocal(entry: LocalSyncEntryRow | null): LocalSyncEntryRow | null {
  return entry ? { ...entry } : null;
}

function cloneMutation(entry: PendingMutationRow): PendingMutationRow;
function cloneMutation(entry: PendingMutationRow | null): PendingMutationRow | null;
function cloneMutation(entry: PendingMutationRow | null): PendingMutationRow | null {
  if (!entry) return null;
  const cloned = { ...entry };
  if ((cloned.status ?? "pending") === "pending") {
    delete cloned.status;
    delete cloned.blockedReason;
    delete cloned.blockedEncryptedSizeBytes;
    delete cloned.blockedMaxFileSizeBytes;
  }
  if (cloned.baseBlobId === null) delete cloned.baseBlobId;
  if (cloned.baseHash === null) delete cloned.baseHash;
  return cloned;
}

function cloneBlob(blob: CachedSyncBlobRow): CachedSyncBlobRow;
function cloneBlob(blob: CachedSyncBlobRow | null): CachedSyncBlobRow | null;
function cloneBlob(blob: CachedSyncBlobRow | null): CachedSyncBlobRow | null {
  return blob
    ? {
        ...blob,
        encryptedBytes: new Uint8Array(blob.encryptedBytes),
      }
    : null;
}

function sortRows<T extends { updatedAt: number; entryId: string }>(rows: T[]): T[] {
  return rows.sort((left, right) =>
    left.updatedAt !== right.updatedAt
      ? left.updatedAt - right.updatedAt
      : left.entryId.localeCompare(right.entryId),
  );
}
