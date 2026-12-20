import {
  EntryStore,
  countEntryProgress,
  toBlobRecord,
  toCachedBlobRow,
  type CachedSyncBlobRow,
  type DeferredSyncFileStore,
  type EntryLookup,
  type EntryReads,
  type PlanIndex,
  type SyncConnection,
  type SyncProgressCounts,
  type SyncStore,
  type FileWriteJournal,
} from "@synch/sync-runtime/store";
import {
  METADATA_ID,
  MIN_PENDING_CREATED_AT,
  SyncDexieDatabase,
  indexEntry,
  syncStoreDbName,
} from "./database";
import { openPlanScratch } from "./plan-index";
import { toSyncConnection } from "./mappers";
import type { EntryRecord, MetadataRecord } from "./records";

// Rebuild snapshots written before metadata updates became atomic, once on upgrade.
const PROGRESS_SNAPSHOT_VERSION = 1;

/** IndexedDB tables and indexes. Rust decides every entry record. */
export class DexieSyncStore extends EntryStore implements SyncStore {
  private readonly db: SyncDexieDatabase;

  constructor(private readonly localVaultId: string) {
    super();
    this.db = new SyncDexieDatabase(syncStoreDbName(localVaultId));
  }

  openPlanScratch() {
    return openPlanScratch(this.db);
  }

  async withPlanIndex<T>(work: (index: PlanIndex) => Promise<T>): Promise<T> {
    const scratch = await this.openPlanScratch();
    try {
      return await work(scratch);
    } finally {
      await scratch.close();
    }
  }

  readonly fileWriteJournal: FileWriteJournal = {
    get: (id) => this.db.textMerges.get(id),
    listEntryIds: () => this.db.textMerges.toCollection().primaryKeys(),
    put: async (intent) => { await this.db.textMerges.put(intent); },
    remove: (id) => this.db.textMerges.delete(id),
  };

  readonly deferredFiles: DeferredSyncFileStore = {
    get: (id) => this.db.deferredFiles.get(id),
    getMany: (ids) => this.db.deferredFiles.bulkGet(ids),
    list: () => this.db.deferredFiles.toArray(),
    put: async (files, preserveSource) => {
      const { entries, blobs, metadata, deferredFiles } = this.db;
      if (preserveSource) {
        await deferredFiles.bulkPut(files);
        return;
      }
      // The entry transaction below joins this one.
      await this.db.transaction("rw", [entries, blobs, metadata, deferredFiles, this.db.uploadParts], async () => {
        await this.deferEntries(files);
        await deferredFiles.bulkPut(files);
      });
    },
    remove: (ids) => this.db.deferredFiles.bulkDelete(ids),
  };

  async initialize(): Promise<void> {
    await this.db.open();
    await this.db.transaction("rw", this.db.entries, this.db.metadata, async () => {
      await this.ensureProgressSnapshot();
    });
  }

  async readLocalVaultId(): Promise<string> {
    return this.localVaultId;
  }

  async readSyncConnection(): Promise<SyncConnection | null> {
    const metadata = await this.readMetadata();
    return toSyncConnection(this.localVaultId, metadata);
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

    await this.writeMetadata({
      remoteVaultId,
      lastPulledCursor: connection.lastPulledCursor,
    });
  }

  async readEntries(lookups: EntryLookup[]): Promise<EntryRecord[][]> {
    if (lookups.length > 2 && lookups.every(lookup =>
      lookup !== "all" && ("localPath" in lookup || "remotePath" in lookup)
    )) {
      // Resolve both unique indexes in one snapshot. IndexedDB returns keys
      // in index order, while Rust expects one group per lookup in input order.
      const { entries } = this.db;
      const local: string[] = [];
      const remote: string[] = [];
      for (const lookup of lookups) {
        if ("localPath" in lookup) local.push(lookup.localPath);
        else remote.push(lookup.remotePath);
      }
      const [localRows, remoteRows] = await this.db.transaction("r", entries, () => Promise.all([
        entries.where("localPathKey").anyOf(local).toArray(),
        entries.where("remotePathKey").anyOf(remote).toArray(),
      ]));
      const byLocal = new Map(localRows.map(row => [row.localPathKey, row]));
      const byRemote = new Map(remoteRows.map(row => [row.remotePathKey, row]));
      return lookups.map(lookup => {
        const row = "localPath" in lookup ? byLocal.get(lookup.localPath) : byRemote.get(lookup.remotePath);
        return row ? [row] : [];
      });
    }
    const found: EntryRecord[][] = [];
    for (const lookup of lookups) found.push(await this.lookup(lookup));
    return found;
  }

  protected override async forEachEntryPage(visit: (page: EntryRecord[], total: number) => void): Promise<void> {
    const { entries } = this.db;
    await this.db.transaction("r", entries, async () => {
      let [total, page] = await Promise.all([
        entries.count(), entries.limit(EntryStore.pageSize).toArray(),
      ]);
      if (total === 0) return visit([], 0);
      let after: string | undefined;
      let seen = 0;
      while (seen < total) {
        const last = page[page.length - 1]?.entryId;
        seen += page.length;
        if (seen > total || typeof last !== "string" || (after !== undefined && last <= after)) {
          throw new Error("Incomplete sync entry snapshot.");
        }
        after = last;
        // Let IndexedDB fetch one page while Wasm decodes the current one.
        if (seen === total) return visit(page, total);
        const next = entries.where(":id").above(after).limit(EntryStore.pageSize).toArray();
        try {
          visit(page, total);
        } catch (error) {
          // The failed visitor aborts the transaction, including this read.
          void next.catch(() => undefined);
          throw error;
        }
        page = await next;
      }
    });
  }

  private async recountProgress(): Promise<SyncProgressCounts> {
    const counts = { completedEntries: 0, totalEntries: 0 };
    await this.forEachEntryPage(page => {
      const delta = countEntryProgress(page);
      counts.completedEntries += delta.completedEntries;
      counts.totalEntries += delta.totalEntries;
    });
    return counts;
  }

  async readUploadPart(entryId: string, mutation: string, part: string) {
    return (await this.db.uploadParts.get([entryId, mutation, part]))?.value ?? null;
  }

  writeUploadPart(entryId: string, mutation: string, part: string, expected: string | null, value: string) {
    const { entries, uploadParts } = this.db;
    return this.db.transaction("rw", entries, uploadParts, async () => {
      if ((await entries.get(entryId))?.pendingMutationId !== mutation ||
          await this.readUploadPart(entryId, mutation, part) !== expected) return false;
      await uploadParts.put({ entryId, mutation, part, value });
      return true;
    });
  }

  async transactEntries(reads: EntryReads, decide: Parameters<SyncStore["transactEntries"]>[1]): Promise<boolean> {
    return await this.db.transaction("rw", [this.db.entries, this.db.blobs, this.db.metadata, this.db.uploadParts], async () => {
      const entries = await this.readEntries(reads.entries);
      const blobs = reads.blobs.length ? await this.db.blobs.bulkGet(reads.blobs) : [];
      const writes = decide(entries, blobs.map((blob) => blob?.hash ?? null));
      if (!writes) return false;
      for (const [entryId, mutation] of writes.retireUploads ?? []) {
        await this.db.uploadParts.where("[entryId+mutation+part]").between(
          [entryId, mutation, ""], [entryId, mutation, "\uffff"], true, true,
        ).delete();
      }
      if (writes.remove.length) await this.db.entries.bulkDelete(writes.remove);
      if (writes.put.length) await this.db.entries.bulkPut(writes.put.map(indexEntry));
      if (writes.blobs.length) await this.db.blobs.bulkPut(writes.blobs);
      await this.applyProgressDelta(writes.progress);
      return true;
    });
  }

  async countSyncProgress(): Promise<SyncProgressCounts> {
    const progress = cachedProgress(await this.readMetadata());
    if (progress) return progress;

    return await this.db.transaction("rw", this.db.entries, this.db.metadata,
      () => this.ensureProgressSnapshot(),
    );
  }

  async getCursor(): Promise<number> {
    return (await this.readMetadata())?.lastPulledCursor ?? 0;
  }

  async setCursor(cursor: number): Promise<void> {
    const connection = await this.readSyncConnection();
    if (!connection) {
      throw new Error("Sync connection is not initialized.");
    }

    await this.writeMetadata({
      remoteVaultId: connection.remoteVaultId,
      lastPulledCursor: cursor,
    });
  }

  async getBlob(blobId: string): Promise<CachedSyncBlobRow | null> {
    const row = await this.db.blobs.get(blobId);
    return row ? toCachedBlobRow(row) : null;
  }

  async putBlob(blob: CachedSyncBlobRow): Promise<void> {
    await this.db.blobs.put(toBlobRecord(blob));
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private async lookup(lookup: EntryLookup): Promise<EntryRecord[]> {
    const { entries } = this.db;
    const one = (row: EntryRecord | undefined) => row ? [row] : [];
    if (lookup === "all") return await entries.toArray();
    if ("installing" in lookup) {
      const { after, limit } = lookup.installing;
      return await entries.where("installingId").above(after).limit(limit).toArray();
    }
    if ("id" in lookup) return one(await entries.get(lookup.id));
    if ("localPath" in lookup) return one(await entries.where("localPathKey").equals(lookup.localPath).first());
    if ("remotePath" in lookup) return one(await entries.where("remotePathKey").equals(lookup.remotePath).first());
    if ("mutationId" in lookup) {
      return one(await entries.where("pendingMutationId").equals(lookup.mutationId).first());
    }
    if ("blocked" in lookup) {
      return await entries.where("pendingStatus").equals("blocked")
        .filter((row) => row.pendingBlockedReason === lookup.blocked).toArray();
    }
    const blocked = "sizeBlocked" in lookup;
    const { limit, exclude } = blocked ? lookup.sizeBlocked : lookup.pending;
    const status = blocked ? "blocked" : "pending";
    let collection = entries
      .where("[pendingStatus+pendingCreatedAt+entryId]")
      .between([status, MIN_PENDING_CREATED_AT, ""], [status, [], []]);
    if (blocked) {
      collection = collection.filter((row) =>
        row.pendingBlockedReason == null || row.pendingBlockedReason === "file_too_large");
    }
    if (exclude.length) {
      const excluded = new Set(exclude);
      collection = collection.filter((row) => !excluded.has(row.entryId));
    }
    if (limit !== null) collection = collection.limit(limit);
    return await collection.toArray();
  }

  private async ensureProgressSnapshot(delta?: SyncProgressCounts): Promise<SyncProgressCounts> {
    const metadata = await this.readMetadata();
    const cached = cachedProgress(metadata, delta);
    if (cached && !delta) return cached;

    // Writes are already visible in this transaction. A recount includes the delta.
    const progress = cached ?? await this.recountProgress();
    await this.saveMetadata(metadata, progress);
    return progress;
  }

  private async applyProgressDelta(delta: SyncProgressCounts): Promise<void> {
    if (delta.completedEntries || delta.totalEntries) await this.ensureProgressSnapshot(delta);
  }

  private async saveMetadata(
    metadata: Pick<MetadataRecord, "remoteVaultId" | "lastPulledCursor"> | null,
    progress: SyncProgressCounts,
  ): Promise<void> {
    await this.db.metadata.put({
      id: METADATA_ID,
      remoteVaultId: metadata?.remoteVaultId ?? null,
      lastPulledCursor: metadata?.lastPulledCursor ?? 0,
      progressSnapshotVersion: PROGRESS_SNAPSHOT_VERSION,
      progressCompletedEntries: progress.completedEntries,
      progressTotalEntries: progress.totalEntries,
    });
  }

  private async readMetadata(): Promise<MetadataRecord | null> {
    return (await this.db.metadata.get(METADATA_ID)) ?? null;
  }

  private async writeMetadata(
    metadata: Pick<MetadataRecord, "remoteVaultId" | "lastPulledCursor">,
  ): Promise<void> {
    await this.db.transaction("rw", this.db.entries, this.db.metadata, async () => {
      const progress = cachedProgress(await this.readMetadata()) ?? await this.recountProgress();
      await this.saveMetadata(metadata, progress);
    });
  }
}

function validProgress(completed: number | undefined, total: number | undefined): SyncProgressCounts | null {
  if (completed === undefined || total === undefined ||
      !Number.isSafeInteger(completed) || !Number.isSafeInteger(total) ||
      completed < 0 || completed > total) return null;
  return { completedEntries: completed, totalEntries: total };
}

function cachedProgress(metadata: MetadataRecord | null, delta?: SyncProgressCounts): SyncProgressCounts | null {
  if (metadata?.progressSnapshotVersion !== PROGRESS_SNAPSHOT_VERSION) return null;
  const current = validProgress(metadata.progressCompletedEntries, metadata.progressTotalEntries);
  if (!current || !delta) return current;
  return validProgress(current.completedEntries + delta.completedEntries, current.totalEntries + delta.totalEntries);
}
