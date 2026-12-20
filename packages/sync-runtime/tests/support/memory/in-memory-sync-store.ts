import {
  EntryStore,
  type EntryRecord,
  type CachedSyncBlobRow,
  type DeferredSyncFile,
  type PullWriteIntent,
  type SyncConnection,
  type SyncEntryRow,
  type DeferredSyncFileStore,
  type EntryLookup,
  type EntryReads,
  type SyncStore,
  type FileWriteJournal,
} from "@synch/sync-runtime/store";

type TestSyncEntryInput = Omit<SyncEntryRow, "localMtime" | "localSize"> &
  Partial<Pick<SyncEntryRow, "localMtime" | "localSize">>;

/**
 * Records in maps. Unlike the database stores, path keys are not unique, so
 * tests can stage two visible files at one path. Path lookups return the first match.
 */
export class InMemorySyncStore extends EntryStore implements SyncStore {
  private connection: SyncConnection | null = null;
  private readonly entries = new Map<string, EntryRecord>();
  private readonly deferred = new Map<string, DeferredSyncFile>();
  private readonly writeIntents = new Map<string, PullWriteIntent>();
  private readonly blobs = new Map<string, CachedSyncBlobRow>();
  readonly fileWriteJournal: FileWriteJournal = {
    get: async (id) => structuredClone(this.writeIntents.get(id)),
    listEntryIds: async () => [...this.writeIntents.keys()],
    put: async (intent) => {
      this.writeIntents.set(intent.entryId, structuredClone(intent));
    },
    remove: async (id) => {
      this.writeIntents.delete(id);
    },
  };
  readonly deferredFiles: DeferredSyncFileStore = {
    get: async (id) => this.deferred.get(id),
    getMany: async (ids) => ids.map((id) => this.deferred.get(id)),
    list: async () => [...this.deferred.values()].map((file) => ({ ...file })),
    put: async (files, preserveSource) => {
      if (!preserveSource) await this.deferEntries(files);
      for (const file of files) this.deferred.set(file.entryId, { ...file });
    },
    remove: async (ids) => {
      for (const id of ids) this.deferred.delete(id);
    },
  };

  constructor(
    private readonly localVaultId: string = crypto.randomUUID(),
    remoteVaultId: string | null = "vault-1",
  ) {
    super();
    if (remoteVaultId === null) return;
    this.connection = {
      localVaultId,
      remoteVaultId,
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

  async readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]> {
    return lookups.map((lookup) => this.lookup(lookup));
  }

  private readonly uploads = new Map<string, Map<string, string>>();

  async readUploadPart(entryId: string, mutation: string, part: string) {
    return this.uploads.get(JSON.stringify([entryId, mutation]))?.get(part) ?? null;
  }

  async writeUploadPart(
    entryId: string,
    mutation: string,
    part: string,
    expected: string | null,
    value: string,
  ) {
    const key = JSON.stringify([entryId, mutation]);
    const rows = this.uploads.get(key) ?? new Map<string, string>();
    if (
      this.entries.get(entryId)?.pendingMutationId !== mutation ||
      (rows.get(part) ?? null) !== expected
    )
      return false;
    rows.set(part, value);
    this.uploads.set(key, rows);
    return true;
  }

  async transactEntries(
    reads: EntryReads,
    decide: Parameters<SyncStore["transactEntries"]>[1],
  ): Promise<boolean> {
    const writes = decide(
      reads.entries.map((lookup) => this.lookup(lookup)),
      reads.blobs.map((id) => this.blobs.get(id)?.hash ?? null),
    );
    if (!writes) return false;
    for (const key of writes.retireUploads ?? []) this.uploads.delete(JSON.stringify(key));
    for (const id of writes.remove) this.entries.delete(id);
    for (const row of writes.put) this.entries.set(row.entryId, structuredClone(row));
    for (const blob of writes.blobs) this.blobs.set(blob.blobId, cloneBlob(blob));
    return true;
  }

  override upsertEntry(entry: TestSyncEntryInput, localPath = entry.path): Promise<void> {
    return super.upsertEntry({ localMtime: null, localSize: null, ...entry }, localPath);
  }

  async getCursor(): Promise<number> {
    return this.connection?.lastPulledCursor ?? 0;
  }

  async setCursor(cursor: number): Promise<void> {
    if (!this.connection) throw new Error("Sync connection is not initialized.");
    this.connection = { ...this.connection, lastPulledCursor: cursor };
  }

  async getBlob(blobId: string): Promise<CachedSyncBlobRow | null> {
    const blob = this.blobs.get(blobId);
    return blob ? cloneBlob(blob) : null;
  }

  async putBlob(blob: CachedSyncBlobRow): Promise<void> {
    this.blobs.set(blob.blobId, cloneBlob(blob));
  }

  async close(): Promise<void> {}

  private lookup(lookup: EntryLookup): EntryRecord[] {
    const rows = [...this.entries.values()];
    const where = (match: (row: EntryRecord) => boolean) =>
      rows.filter(match).map((row) => structuredClone(row));
    if (lookup === "all") return where(() => true);
    if ("installing" in lookup) {
      const { after, limit } = lookup.installing;
      return where(
        (row) =>
          row.entryId > after &&
          row.remoteKnown &&
          row.remoteV3 != null &&
          row.remoteRevision > row.baseRevision,
      )
        .sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
        .slice(0, limit);
    }
    if ("id" in lookup) return where((row) => row.entryId === lookup.id);
    if ("localPath" in lookup) return where((row) => row.localPathKey === lookup.localPath);
    if ("remotePath" in lookup) return where((row) => row.remotePathKey === lookup.remotePath);
    if ("mutationId" in lookup)
      return where((row) => row.pendingMutationId === lookup.mutationId).slice(0, 1);
    if ("blocked" in lookup) {
      return where(
        (row) => row.pendingStatus === "blocked" && row.pendingBlockedReason === lookup.blocked,
      );
    }
    const { limit, exclude } = lookup.pending;
    const pending = where(
      (row) => !exclude.includes(row.entryId) && row.pendingStatus === "pending",
    ).sort(
      (a, b) =>
        (a.pendingCreatedAt ?? 0) - (b.pendingCreatedAt ?? 0) ||
        (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0),
    );
    return limit === null ? pending : pending.slice(0, limit);
  }
}

export function createTestSyncStore(
  localVaultId?: string,
  remoteVaultId?: string | null,
): InMemorySyncStore {
  return new InMemorySyncStore(localVaultId, remoteVaultId);
}

function cloneBlob(blob: CachedSyncBlobRow): CachedSyncBlobRow {
  return { ...blob, encryptedBytes: new Uint8Array(blob.encryptedBytes) };
}
