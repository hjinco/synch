import type { ManifestDecision, ManifestEntry } from "../../contracts/pull";

/** Already applied and recovery-only entries still participate in path ownership. */
export function selectManifest(entries: readonly ManifestEntry[]): ManifestDecision[] {
  const latest = new Map<string, ManifestEntry>();
  for (const item of entries) {
    if (!item.managedLive) continue;
    const current = latest.get(item.path);
    if (!current || item.updatedSeq > current.updatedSeq ||
        (item.updatedSeq === current.updatedSeq && item.entryId > current.entryId)) {
      latest.set(item.path, item);
    }
  }
  return entries.map(item => {
    if (item.applied) return "ignore";
    const owner = latest.get(item.path);
    if (owner && owner.entryId !== item.entryId) return "supersede";
    return item.contextOnly ? "ignore" : "inspect";
  });
}
