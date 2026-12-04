import type { PendingMutationRow } from "../../store/records";
import type { SyncStore } from "../../store/ports";

export function referencesBaseBlob(mutation: PendingMutationRow): boolean {
  return mutation.op === "upsert" && mutation.baseRevision > 0 &&
    mutation.blobId !== null && mutation.blobId === mutation.baseBlobId &&
    mutation.hash !== null && mutation.hash === mutation.baseHash;
}

// Check both the mutation and its base under the entry lock.
export function isCurrentMutation(current: PendingMutationRow | null, mutation: PendingMutationRow): boolean {
  return current?.mutationId === mutation.mutationId && current.baseRevision === mutation.baseRevision;
}

export function selectPending(
  store: Pick<SyncStore, "deferredFiles" | "listDirtyEntries" | "getDirtyEntryMutation">,
  priorityEntryIds?: readonly string[],
) {
  // An entry may have moved remotely from an included path into an excluded
  // folder. Its queued local mutation still names the old path.
  const deferredIds = new Set<string>();
  const listReady = async (limit: number, excluded: ReadonlySet<string>) => {
    while (true) {
      const ids = deferredIds.size ? new Set([...excluded, ...deferredIds]) : excluded;
      const rows = await store.listDirtyEntries(limit, ids);
      const files = store.deferredFiles;
      if (!files || !rows.length) return rows;
      const markers = await files.getMany(rows.map((row) => row.entryId));
      for (const file of markers) {
        if (file) deferredIds.add(file.entryId);
      }
      const ready = rows.filter((row) => !deferredIds.has(row.entryId));
      if (ready.length) return ready;
    }
  };

  async function nextBatch(limit: number, excluded: ReadonlySet<string>) {
    if (priorityEntryIds?.length) {
      const priority: PendingMutationRow[] = [];
      for (const entryId of new Set(priorityEntryIds)) {
        if (deferredIds.has(entryId) || await store.deferredFiles?.get(entryId)) continue;
        const mutation = await store.getDirtyEntryMutation(entryId);
        if (mutation && mutation.status !== "blocked") priority.push(mutation);
      }
      if (priority.length > 0) {
        // Return an empty supply while priority entries are in flight;
        // otherwise a faster stale entry could stop the batch before its
        // path owner commits. The pipeline reloads after every commit.
        return priority.filter((mutation) => !excluded.has(mutation.entryId)).slice(0, limit);
      }
    }
    return await listReady(limit, excluded);
  }

  return {
    nextBatch,
    defer(entryId: string) { deferredIds.add(entryId); },
    async hasMore() { return (await listReady(1, new Set())).length > 0; },
  };
}
