import { InMemorySyncStore } from "@synch/sync-runtime/testing";
import type { EntryLookup, EntryRecord } from "@synch/sync-runtime/store";

// The test store scans every row for each path/ID and clones the whole pending
// queue before paging. Keep those costs out of large initial transfer samples.
// The same adapter runs on both sides of a comparison. The base store still
// owns all transactions, upload journals, blob reads and full-table scans.
export class InitialStore extends InMemorySyncStore {
  private readonly byId = new Map<string, EntryRecord>();
  private readonly byLocal = new Map<string, EntryRecord>();
  private readonly byRemote = new Map<string, EntryRecord>();
  private readonly byMutation = new Map<string, EntryRecord>();

  private indexed(queries: EntryLookup[]): EntryRecord[][] | undefined {
    const results: EntryRecord[][] = [];
    for (const query of queries) {
      if (query === "all" || "installing" in query || "blocked" in query) return;
      if ("pending" in query) {
        const { limit, exclude } = query.pending;
        const skipped = new Set(exclude);
        const rows = [...this.byId.values()]
          .filter(row => row.pendingStatus === "pending" && !skipped.has(row.entryId))
          .sort((a, b) => (a.pendingCreatedAt ?? 0) - (b.pendingCreatedAt ?? 0)
            || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
        results.push(structuredClone(rows.slice(0, limit ?? rows.length)));
      } else {
        const row = "id" in query ? this.byId.get(query.id)
          : "localPath" in query ? this.byLocal.get(query.localPath)
          : "remotePath" in query ? this.byRemote.get(query.remotePath)
          : this.byMutation.get(query.mutationId);
        results.push(row ? [structuredClone(row)] : []);
      }
    }
    return results;
  }

  override async readEntries(queries: EntryLookup[]) {
    return this.indexed(queries) ?? super.readEntries(queries);
  }

  override transactEntries(...[reads, decide]: Parameters<InMemorySyncStore["transactEntries"]>) {
    const indexed = this.indexed(reads.entries);
    return super.transactEntries(indexed ? { ...reads, entries: [] } : reads, (entries, hashes) => {
      const writes = decide(indexed ?? entries, hashes);
      if (!writes) return null;
      // The in-memory store applies the writes synchronously. Release old
      // keys first, including updates which do not explicitly remove a row.
      for (const id of [...writes.remove, ...writes.put.map(row => row.entryId)]) {
        const row = this.byId.get(id);
        if (row?.localPathKey != null) this.byLocal.delete(row.localPathKey);
        if (row?.remotePathKey != null) this.byRemote.delete(row.remotePathKey);
        if (row?.pendingMutationId != null) this.byMutation.delete(row.pendingMutationId);
        this.byId.delete(id);
      }
      for (const row of structuredClone(writes.put)) {
        this.byId.set(row.entryId, row);
        if (row.localPathKey != null) this.byLocal.set(row.localPathKey, row);
        if (row.remotePathKey != null) this.byRemote.set(row.remotePathKey, row);
        if (row.pendingMutationId != null) this.byMutation.set(row.pendingMutationId, row);
      }
      return writes;
    });
  }
}
