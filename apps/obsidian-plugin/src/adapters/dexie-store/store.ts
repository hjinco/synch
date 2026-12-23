import {
  EntryStore,
  countEntryProgress,
  toBlobRecord,
  toCachedBlobRow,
  type CachedSyncBlobRow,
  type DeferredSyncFileStore,
  type EntryLookup,
  type EntryReads,
  type EntryScanFields,
  type PlanIndex,
  type SyncConnection,
  type SyncProgressCounts,
  type SyncStore,
  type FileWriteJournal,
} from "@synch/sync-runtime/store";
import {
  LEGACY_PROGRESS_SNAPSHOT_VERSION,
  METADATA_ID,
  MIN_PENDING_CREATED_AT,
  PROGRESS_SNAPSHOT_VERSION,
  SyncDexieDatabase,
  indexEntry,
  syncStoreDbName,
} from "./database";
import { invalidatePages, pageRanges, scanPages, visitEntries } from "./scan-pages";
import { openPlanScratch } from "./plan-index";
import { toSyncConnection } from "./mappers";
import type { EntryRecord, MetadataRecord } from "./records";

type OwnerLookup = Extract<
  EntryLookup,
  { id: string } | { localPath: string } | { remotePath: string }
>;

function one(row: EntryRecord | undefined): EntryRecord[] {
  return row ? [row] : [];
}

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
    put: async (intent) => {
      await this.db.textMerges.put(intent);
    },
    remove: (id) => this.db.textMerges.delete(id),
  };

  readonly deferredFiles: DeferredSyncFileStore = {
    get: (id) => this.db.deferredFiles.get(id),
    getMany: (ids) => {
      const { deferredFiles } = this.db;
      if (ids.length < 2) return deferredFiles.bulkGet(ids);
      return this.db.transaction("r", deferredFiles, async () =>
        (await deferredFiles.count())
          ? deferredFiles.bulkGet(ids)
          : Array.from(ids, () => undefined),
      );
    },
    list: () => this.db.deferredFiles.toArray(),
    put: async (files, preserveSource) => {
      const { entries, blobs, metadata, deferredFiles, uploadParts, scanPages } = this.db;
      if (preserveSource) {
        await deferredFiles.bulkPut(files);
        return;
      }
      // The entry transaction below joins this one.
      await this.db.transaction(
        "rw",
        [entries, blobs, metadata, deferredFiles, uploadParts, scanPages],
        async () => {
          await this.deferEntries(files);
          await deferredFiles.bulkPut(files);
        },
      );
    },
    remove: (ids) => this.db.deferredFiles.bulkDelete(ids),
  };

  async initialize(): Promise<void> {
    await this.db.open();
    await this.db.transaction(
      "rw",
      this.db.entries,
      this.db.metadata,
      this.db.scanPages,
      async () => {
        const saved = await this.readMetadata();
        if (saved?.progressSnapshotVersion !== PROGRESS_SNAPSHOT_VERSION) {
          await this.db.scanPages.clear();
        }
        await this.ensureProgressSnapshot(saved);
      },
    );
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
    if (lookups.length > 1 && lookups.every((lookup) => lookup !== "all" && "id" in lookup)) {
      // bulkGet preserves input order, duplicate keys and holes in one snapshot.
      const rows = await this.db.entries.bulkGet(lookups.map((lookup) => lookup.id));
      return rows.map(one);
    }
    if (
      lookups.length > 2 &&
      lookups.every(
        (lookup) => lookup !== "all" && ("localPath" in lookup || "remotePath" in lookup),
      )
    ) {
      // Resolve both unique indexes in one snapshot. IndexedDB returns keys
      // in index order, while Rust expects one group per lookup in input order.
      const { entries } = this.db;
      const local: string[] = [];
      const remote: string[] = [];
      for (const lookup of lookups) {
        if ("localPath" in lookup) local.push(lookup.localPath);
        else remote.push(lookup.remotePath);
      }
      const [localRows, remoteRows] = await this.db.transaction("r", entries, () =>
        Promise.all([
          entries.where("localPathKey").anyOf(local).toArray(),
          entries.where("remotePathKey").anyOf(remote).toArray(),
        ]),
      );
      const byLocal = new Map(localRows.map((row) => [row.localPathKey, row]));
      const byRemote = new Map(remoteRows.map((row) => [row.remotePathKey, row]));
      return lookups.map((lookup) => {
        const row =
          "localPath" in lookup ? byLocal.get(lookup.localPath) : byRemote.get(lookup.remotePath);
        return row ? [row] : [];
      });
    }
    if (
      lookups.length > 1 &&
      lookups.every(
        (lookup) =>
          lookup !== "all" && ("id" in lookup || "localPath" in lookup || "remotePath" in lookup),
      )
    ) {
      return this.db.transaction("r", this.db.entries, () => this.readOwners(lookups));
    }
    const found: EntryRecord[][] = [];
    for (const lookup of lookups) found.push(await this.lookup(lookup));
    return found;
  }

  override async scanEntries(
    fields: EntryScanFields,
    visit: (json: string, total: number) => void,
    paired = false,
  ) {
    if (fields !== "reconcile" || !paired) return super.scanEntries(fields, visit, paired);
    await scanPages(
      this.db,
      EntryStore.pageSize,
      (rows) => this.encodePage(fields, rows, paired),
      visit,
    );
  }

  protected override async forEachEntryPage(
    visit: (page: EntryRecord[], total: number) => void,
  ): Promise<void> {
    await visitEntries(this.db, EntryStore.pageSize, visit);
  }

  private async recountProgress(): Promise<SyncProgressCounts> {
    const counts = { completedEntries: 0, totalEntries: 0 };
    await this.forEachEntryPage((page) => {
      const delta = countEntryProgress(page);
      counts.completedEntries += delta.completedEntries;
      counts.totalEntries += delta.totalEntries;
    });
    return counts;
  }

  async readUploadPart(entryId: string, mutation: string, part: string) {
    return (await this.db.uploadParts.get([entryId, mutation, part]))?.value ?? null;
  }

  writeUploadPart(
    entryId: string,
    mutation: string,
    part: string,
    expected: string | null,
    value: string,
  ) {
    const { entries, uploadParts } = this.db;
    return this.db.transaction("rw", entries, uploadParts, async () => {
      if (
        (await entries.get(entryId))?.pendingMutationId !== mutation ||
        (await this.readUploadPart(entryId, mutation, part)) !== expected
      )
        return false;
      await uploadParts.put({ entryId, mutation, part, value });
      return true;
    });
  }

  async transactEntries(
    reads: EntryReads,
    decide: Parameters<SyncStore["transactEntries"]>[1],
  ): Promise<boolean> {
    const { entries: table, blobs: contents, metadata, uploadParts, scanPages } = this.db;
    return await this.db.transaction(
      "rw",
      [table, contents, metadata, uploadParts, scanPages],
      async () => {
        const [entries, blobs, ranges] = await Promise.all([
          this.readEntries(reads.entries),
          reads.blobs.length ? contents.bulkGet(reads.blobs) : [],
          pageRanges(scanPages),
        ]);
        const writes = decide(
          entries,
          blobs.map((blob) => blob?.hash ?? null),
        );
        if (!writes) return false;
        // Retire independent upload ranges together. Bound outstanding requests
        // even for a large reconciliation plan, in the same atomic transaction.
        const retired = writes.retireUploads ?? [];
        // Direct blocks also retire their attempt, but only multipart
        // uploads have ranges. Check once inside the same transaction.
        if (retired.length && (await uploadParts.count())) {
          const batchSize = 32;
          for (let i = 0; i < retired.length; i += batchSize) {
            await Promise.all(
              retired
                .slice(i, i + batchSize)
                .map(([entryId, mutation]) =>
                  uploadParts
                    .where("[entryId+mutation+part]")
                    .between([entryId, mutation, ""], [entryId, mutation, "\uffff"], true, true)
                    .delete(),
                ),
            );
          }
        }
        if (writes.remove.length) await table.bulkDelete(writes.remove);
        const { completedEntries, totalEntries } = writes.progress;
        const [snapshot] = await Promise.all([
          completedEntries || totalEntries ? this.readMetadata() : undefined,
          invalidatePages(scanPages, ranges, writes),
          writes.put.length ? table.bulkPut(writes.put.map(indexEntry)) : undefined,
          writes.blobs.length ? contents.bulkPut(writes.blobs) : undefined,
        ]);
        // A missing progress cache requires a recount with the writes visible.
        if (snapshot !== undefined) await this.ensureProgressSnapshot(snapshot, writes.progress);
        return true;
      },
    );
  }

  async countSyncProgress(): Promise<SyncProgressCounts> {
    const progress = cachedProgress(await this.readMetadata());
    if (progress) return progress;

    return await this.db.transaction("rw", this.db.entries, this.db.metadata, async () =>
      this.ensureProgressSnapshot(await this.readMetadata()),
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

  private async readOwners(lookups: OwnerLookup[]): Promise<EntryRecord[][]> {
    const ids = lookups.flatMap((lookup) => ("id" in lookup ? [lookup.id] : []));
    // A single edit should queue all its reads in the first turn.
    if (ids.length < 2) return Promise.all(lookups.map((lookup) => this.lookup(lookup)));

    // The indexes are unique. A row already read by ID in this transaction
    // also answers lookups for its visible keys. A tombstone may have a
    // path but no key, so always query the index for unmatched names.
    const rows = await this.db.entries.bulkGet(ids);
    const local = new Map<string, EntryRecord>();
    const remote = new Map<string, EntryRecord>();
    for (const row of rows) {
      if (row?.localPathKey != null) local.set(row.localPathKey, row);
      if (row?.remotePathKey != null) remote.set(row.remotePathKey, row);
    }
    let index = 0;
    return Promise.all(
      lookups.map((lookup) => {
        if ("id" in lookup) return Promise.resolve(one(rows[index++]));
        const row =
          "localPath" in lookup ? local.get(lookup.localPath) : remote.get(lookup.remotePath);
        return row ? Promise.resolve([row]) : this.lookup(lookup);
      }),
    );
  }

  private async lookup(lookup: EntryLookup): Promise<EntryRecord[]> {
    const { entries } = this.db;
    if (lookup === "all") return await entries.toArray();
    if ("installing" in lookup) {
      const { after, limit } = lookup.installing;
      return await entries.where("installingId").above(after).limit(limit).toArray();
    }
    if ("id" in lookup) return one(await entries.get(lookup.id));
    if ("localPath" in lookup)
      return one(await entries.where("localPathKey").equals(lookup.localPath).first());
    if ("remotePath" in lookup)
      return one(await entries.where("remotePathKey").equals(lookup.remotePath).first());
    if ("mutationId" in lookup) {
      return one(await entries.where("pendingMutationId").equals(lookup.mutationId).first());
    }
    if ("blocked" in lookup) {
      return await entries
        .where("[pendingStatus+pendingCreatedAt+entryId]")
        .between(["blocked"], ["blocked", []])
        .filter((row) => row.pendingBlockedReason === lookup.blocked)
        .sortBy("entryId");
    }
    const { limit, exclude, event } = lookup.pending;
    let collection = entries
      .where("[pendingStatus+pendingCreatedAt+entryId]")
      .between(["pending", MIN_PENDING_CREATED_AT, ""], ["pending", [], []]);
    if (event && limit === null && !exclude.length) {
      return this.db.transaction("r", entries, async (tx) => {
        const indexes = tx.idbtrans.objectStore("entries").indexNames;
        if (
          !indexes.contains("pendingOp") ||
          !indexes.contains("v3Displacement.slot") ||
          (event.hash != null && !indexes.contains("pendingHash"))
        )
          return collection.toArray();
        // A pending delete may need its encrypted v2 path opened in Rust.
        // Keep all deletes and the original queue order, including ties.
        const groups = await Promise.all([
          entries.where("pendingOp").equals("delete").toArray(),
          entries.where("v3Displacement.slot").aboveOrEqual(0).toArray(),
          event.hash == null ? [] : entries.where("pendingHash").equals(event.hash).toArray(),
        ]);
        const found = new Map<string, EntryRecord>();
        for (const group of groups)
          for (const row of group) {
            if (
              row.pendingStatus === "pending" &&
              row.pendingCreatedAt != null &&
              row.pendingCreatedAt >= MIN_PENDING_CREATED_AT
            )
              found.set(row.entryId, row);
          }
        return [...found.values()].sort(
          (a, b) =>
            a.pendingCreatedAt! - b.pendingCreatedAt! ||
            (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0),
        );
      });
    }
    if (exclude.length) {
      const excluded = new Set(exclude);
      // A JS cursor would deserialize every skipped edit on every page.
      // At most excluded.size keys can be missing from a bounded prefix.
      if (limit !== null && limit + excluded.size <= 0xffff_ffff) {
        return this.db.transaction("r", entries, async () => {
          const keys = await collection.limit(limit + excluded.size).primaryKeys();
          const selected = keys.filter((key) => !excluded.has(key)).slice(0, limit);
          const rows = await entries.bulkGet(selected);
          return rows.filter((row) => row !== undefined);
        });
      }
      collection = collection.filter((row) => !excluded.has(row.entryId));
    }
    if (limit !== null) collection = collection.limit(limit);
    return await collection.toArray();
  }

  private async ensureProgressSnapshot(
    metadata: MetadataRecord | null,
    delta?: SyncProgressCounts,
  ): Promise<SyncProgressCounts> {
    const cached = cachedProgress(metadata, delta);
    if (cached && !delta) return cached;

    // Writes are already visible in this transaction. A recount includes the delta.
    const progress = cached ?? (await this.recountProgress());
    await this.saveMetadata(metadata, progress);
    return progress;
  }

  private async saveMetadata(
    metadata: MetadataRecord | null,
    progress: SyncProgressCounts,
    connection: Pick<MetadataRecord, "remoteVaultId" | "lastPulledCursor"> | null = metadata,
  ): Promise<void> {
    // Never re-enable scan pages while an older instance might still write.
    const snapshot =
      metadata?.progressSnapshotVersion === PROGRESS_SNAPSHOT_VERSION
        ? { progressSnapshotVersion: PROGRESS_SNAPSHOT_VERSION, progress }
        : {
            progressSnapshotVersion: LEGACY_PROGRESS_SNAPSHOT_VERSION,
            progressCompletedEntries: progress.completedEntries,
            progressTotalEntries: progress.totalEntries,
          };
    await this.db.metadata.put({
      id: METADATA_ID,
      remoteVaultId: connection?.remoteVaultId ?? null,
      lastPulledCursor: connection?.lastPulledCursor ?? 0,
      ...snapshot,
    });
  }

  private async readMetadata(): Promise<MetadataRecord | null> {
    return (await this.db.metadata.get(METADATA_ID)) ?? null;
  }

  private async writeMetadata(
    metadata: Pick<MetadataRecord, "remoteVaultId" | "lastPulledCursor">,
  ): Promise<void> {
    await this.db.transaction("rw", this.db.entries, this.db.metadata, async () => {
      const saved = await this.readMetadata();
      const progress = cachedProgress(saved) ?? (await this.recountProgress());
      await this.saveMetadata(saved, progress, metadata);
    });
  }
}

function validProgress(
  completed: number | undefined,
  total: number | undefined,
): SyncProgressCounts | null {
  if (
    completed === undefined ||
    total === undefined ||
    !Number.isSafeInteger(completed) ||
    !Number.isSafeInteger(total) ||
    completed < 0 ||
    completed > total
  )
    return null;
  return { completedEntries: completed, totalEntries: total };
}

function cachedProgress(
  metadata: MetadataRecord | null,
  delta?: SyncProgressCounts,
): SyncProgressCounts | null {
  if (
    metadata?.progressSnapshotVersion !== PROGRESS_SNAPSHOT_VERSION &&
    metadata?.progressSnapshotVersion !== LEGACY_PROGRESS_SNAPSHOT_VERSION
  )
    return null;
  const current =
    metadata.progressSnapshotVersion === PROGRESS_SNAPSHOT_VERSION
      ? validProgress(metadata.progress?.completedEntries, metadata.progress?.totalEntries)
      : validProgress(metadata.progressCompletedEntries, metadata.progressTotalEntries);
  if (!current || !delta) return current;
  return validProgress(
    current.completedEntries + delta.completedEntries,
    current.totalEntries + delta.totalEntries,
  );
}
