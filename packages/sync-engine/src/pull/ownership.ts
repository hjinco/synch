interface ManagedEntry {
  path: string;
  entryId: string;
  updatedSeq: number;
}

/** Only live entries compete for a managed path. A tombstone belongs to its original entry. */
export function latestManagedOwners(entries: readonly ManagedEntry[]): ManagedEntry[] {
  const latest = new Map<string, ManagedEntry>();
  for (const item of entries) {
    const current = latest.get(item.path);
    if (!current || item.updatedSeq > current.updatedSeq ||
        (item.updatedSeq === current.updatedSeq && item.entryId > current.entryId)) {
      latest.set(item.path, item);
    }
  }
  return [...latest.values()];
}
