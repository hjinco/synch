import type { LocalEntry, RemoteEntry } from "../entries";

interface ScanEntry {
  entryId: string;
  remote: RemoteEntry | null;
  local: LocalEntry | null;
}

type BaselineUpdate =
  | { entryId: string; deleteEntry: true }
  | { entryId: string; clearDirty: true; local: LocalEntry };

/** Undo excluded mutations in the scan snapshot first. If a pending rename
 * vacated a path that has since been reused, compare the bytes now at that path
 * to its original remote entry. No vault files are moved or removed here. */
export function restoreScanBaselines(
  excluded: readonly ScanEntry[],
  entries: readonly ScanEntry[],
): BaselineUpdate[] {
  if (!excluded.length) return [];
  const updates = new Map<string, BaselineUpdate>();
  const owners = new Map<string, ScanEntry>();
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
    if (owner && owner.entryId !== entry.entryId) queue.push(owner);
  }
  return [...updates.values()];
}
