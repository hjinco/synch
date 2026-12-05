import type { SyncEngineContract } from "@synch/sync-engine";
import type { PendingMutationRow } from "../../store/records";
import type { SyncStore } from "../../store/ports";

export function selectPending(
  engine: Pick<SyncEngineContract, "planPush">,
  store: Pick<SyncStore, "deferredFiles" | "listDirtyEntries" | "getDirtyEntryMutation">,
  priorityEntryIds?: readonly string[],
) {
  // An entry may have moved remotely from an included path into an excluded
  // folder. Its queued local mutation still names the old path.
  const deferredIds = new Set<string>();
  function plan(rows: PendingMutationRow[], limit: number, excluded: ReadonlySet<string>, priority: boolean) {
    const byId = new Map(rows.map(row => [row.entryId, row]));
    const result = engine.planPush({
      candidates: rows.map(row => ({ entryId: row.entryId, blocked: row.status === "blocked" })),
      deferred: rows.filter(row => deferredIds.has(row.entryId)).map(row => row.entryId),
      inFlight: [...excluded], limit, priority,
    });
    return { loadRegular: result.loadRegular, rows: result.entryIds.map(id => byId.get(id)!) };
  }

  const listReady = async (limit: number, excluded: ReadonlySet<string>) => {
    while (true) {
      const ids = deferredIds.size ? new Set([...excluded, ...deferredIds]) : excluded;
      const rows = await store.listDirtyEntries(limit, ids);
      const files = store.deferredFiles;
      if (!rows.length) return rows;
      const markers = await files?.getMany(rows.map((row) => row.entryId)) ?? [];
      for (const file of markers) {
        if (file) deferredIds.add(file.entryId);
      }
      const ready = plan(rows, limit, excluded, false).rows;
      if (ready.length) return ready;
      for (const row of rows) deferredIds.add(row.entryId);
    }
  };

  async function nextBatch(limit: number, excluded: ReadonlySet<string>) {
    if (priorityEntryIds?.length) {
      const priority: PendingMutationRow[] = [];
      for (const entryId of new Set(priorityEntryIds)) {
        if (deferredIds.has(entryId) || await store.deferredFiles?.get(entryId)) continue;
        const mutation = await store.getDirtyEntryMutation(entryId);
        if (mutation) priority.push(mutation);
      }
      const result = plan(priority, limit, excluded, true);
      if (!result.loadRegular) return result.rows;
    }
    return await listReady(limit, excluded);
  }

  return {
    nextBatch,
    defer: (entryId: string) => { deferredIds.add(entryId); },
    async hasMore() { return (await listReady(1, new Set())).length > 0; },
  };
}
