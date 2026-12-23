import { InMemorySyncStore } from "@synch/sync-runtime/testing";
import type { EntryLookup, EntryRecord } from "@synch/sync-runtime/store";

// The test store scans every row for each path/ID and clones the whole pending
// queue before paging. Keep those costs out of large initial transfer samples.
// The same adapter runs on both sides of a comparison. The base store still
// owns all transactions, upload journals, blob reads and full-table scans.
export class InitialStore extends InMemorySyncStore {
  readonly io = {
    storeTransactions: 0,
    storeRowsWritten: 0,
    storeReads: 0,
    storeRowsRead: 0,
    idReadCalls: 0,
  };
  private count(rows: EntryRecord[][]) {
    this.io.storeReads++;
    for (const group of rows) this.io.storeRowsRead += group.length;
  }

  private readonly byId = new Map<string, EntryRecord>();
  private readonly byLocal = new Map<string, EntryRecord>();
  private readonly byRemote = new Map<string, EntryRecord>();
  private readonly byMutation = new Map<string, EntryRecord>();
  private readonly pending = new Map<string, number>();
  private readonly pendingOwners = new Set<string>();
  private ordered?: string[];
  private first = 0;
  private readonly progress = { completedEntries: 0, totalEntries: 0 };

  // Like Dexie, apply the engine's deltas instead of performing a full
  // table scan for every watcher notification on either side of an A/B.
  override async countSyncProgress() {
    return { ...this.progress };
  }

  // Acknowledgements usually retire the head of a long queue. Retiring rows
  // preserves its order. Inserts and changes of priority invalidate the order.
  private page(limit: number | null, exclude: string[]) {
    if (!this.ordered) {
      this.first = 0;
      this.ordered = [...this.pending.keys()].sort(
        (a, b) => this.pending.get(a)! - this.pending.get(b)! || (a < b ? -1 : a > b ? 1 : 0),
      );
    }
    while (this.first < this.ordered.length && !this.pending.has(this.ordered[this.first]))
      this.first++;
    const skipped = new Set(exclude);
    const rows: EntryRecord[] = [];
    for (
      let i = this.first;
      i < this.ordered.length && (limit === null || rows.length < limit);
      i++
    ) {
      const id = this.ordered[i];
      if (this.pending.has(id) && !skipped.has(id)) rows.push(this.byId.get(id)!);
    }
    return structuredClone(rows);
  }

  private updatePending(row: EntryRecord) {
    if (
      row.pendingStatus === "pending" &&
      (row.pendingOp === "delete" || "v3Displacement" in row)
    ) {
      this.pendingOwners.add(row.entryId);
    }
    const time = row.pendingCreatedAt ?? 0;
    if (row.pendingStatus !== "pending") this.pending.delete(row.entryId);
    else if (this.pending.get(row.entryId) !== time) {
      this.pending.set(row.entryId, time);
      this.ordered = undefined;
    }
  }

  private indexed(queries: EntryLookup[]): EntryRecord[][] | undefined {
    const results: EntryRecord[][] = [];
    for (const query of queries) {
      if (query === "all" || "installing" in query || "blocked" in query) return;
      if ("pending" in query) {
        const { limit, exclude, event } = query.pending;
        // An empty sparse index rules out pending owners on a create.
        // Other events can use the complete queue as a correct superset.
        const empty = event && event.hash == null && this.pendingOwners.size === 0;
        results.push(empty ? [] : this.page(limit, exclude));
      } else {
        const row =
          "id" in query
            ? this.byId.get(query.id)
            : "localPath" in query
              ? this.byLocal.get(query.localPath)
              : "remotePath" in query
                ? this.byRemote.get(query.remotePath)
                : this.byMutation.get(query.mutationId);
        results.push(row ? [structuredClone(row)] : []);
      }
    }
    return results;
  }

  override async readEntries(queries: EntryLookup[]) {
    const rows = this.indexed(queries) ?? (await super.readEntries(queries));
    if (queries.length && queries.every((query) => query !== "all" && "id" in query))
      this.io.idReadCalls++;
    this.count(rows);
    return rows;
  }

  override transactEntries(...[reads, decide]: Parameters<InMemorySyncStore["transactEntries"]>) {
    const indexed = this.indexed(reads.entries);
    return super.transactEntries(indexed ? { ...reads, entries: [] } : reads, (entries, hashes) => {
      this.io.storeTransactions++;
      this.count(indexed ?? entries);
      const writes = decide(indexed ?? entries, hashes);
      if (!writes) return null;
      this.progress.completedEntries += writes.progress.completedEntries;
      this.progress.totalEntries += writes.progress.totalEntries;
      this.io.storeRowsWritten += writes.put.length + writes.remove.length;
      // The in-memory store applies the writes synchronously. Release old
      // keys first, including updates which do not explicitly remove a row.
      for (const id of [...writes.remove, ...writes.put.map((row) => row.entryId)]) {
        this.pendingOwners.delete(id);
        const row = this.byId.get(id);
        if (row?.localPathKey != null) this.byLocal.delete(row.localPathKey);
        if (row?.remotePathKey != null) this.byRemote.delete(row.remotePathKey);
        if (row?.pendingMutationId != null) this.byMutation.delete(row.pendingMutationId);
        this.byId.delete(id);
      }
      for (const id of writes.remove) this.pending.delete(id);
      for (const row of structuredClone(writes.put)) {
        this.updatePending(row);
        this.byId.set(row.entryId, row);
        if (row.localPathKey != null) this.byLocal.set(row.localPathKey, row);
        if (row.remotePathKey != null) this.byRemote.set(row.remotePathKey, row);
        if (row.pendingMutationId != null) this.byMutation.set(row.pendingMutationId, row);
      }
      return writes;
    });
  }
}
