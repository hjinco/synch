interface Candidate {
  state: { entryId: string; deleted: boolean; updatedSeq: number };
  metadata: { path: string };
}

export function findLatestManagedEntryByPath(
  shouldUseLatestRemoteVersion: ((path: string) => boolean) | undefined,
  manifest: Candidate[],
): Map<string, string> {
  const latest = new Map<string, Candidate>();
  for (const item of manifest) {
    const path = item.metadata.path;
    // Tombstones are scoped to their entry id. They must not defeat a live
    // state for another entry that now owns the same managed config path.
    if (item.state.deleted || !shouldUseLatestRemoteVersion?.(path)) {
      continue;
    }

    const current = latest.get(path);
    if (
      !current ||
      item.state.updatedSeq > current.state.updatedSeq ||
      (item.state.updatedSeq === current.state.updatedSeq &&
        item.state.entryId > current.state.entryId)
    ) {
      latest.set(path, item);
    }
  }

  return new Map(
    [...latest].map(([path, item]) => [path, item.state.entryId]),
  );
}
