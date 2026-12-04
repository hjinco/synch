import type { SyncReconcileEntryState, SyncReconcileEntryUpdate } from "../../store/records";

/** Undo excluded mutations in the scan snapshot first. If a pending rename
 * vacated a path that has since been reused, compare the bytes now at that path
 * to its original remote entry. No vault files are moved or removed here. */
export function restoreScanBaselines(
  excluded: SyncReconcileEntryState[],
  entries: SyncReconcileEntryState[],
): Map<string, SyncReconcileEntryUpdate> {
  const updates = new Map<string, SyncReconcileEntryUpdate>();
  if (!excluded.length) return updates;
  const owners = new Map<string, SyncReconcileEntryState>();
  for (const entry of entries) {
    if (entry.local?.path && !entry.local.deleted) owners.set(entry.local.path, entry);
  }
  const queue = [...excluded];
  for (const entry of queue) {
    if (updates.has(entry.entryId)) continue;
    const remote = entry.remote;
    if (!remote || remote.revision === 0) {
      updates.set(entry.entryId, { entryId: entry.entryId, deleteEntry: true });
      continue;
    }
    updates.set(entry.entryId, {
      entryId: entry.entryId, clearDirty: true,
      local: { ...remote, localMtime: null, localSize: null },
    });
    const owner = !remote.deleted && remote.path ? owners.get(remote.path) : undefined;
    if (owner && owner !== entry) queue.push(owner);
  }
  return updates;
}
