import type { LocalAction, LocalChange } from "../../contracts/reconcile";
import { shouldRequireBaseBlob } from "../../rules/text-merge-policy";
import type { LocalEntry, LocalFileStat, RemoteEntry } from "../../contracts/entries";

export function canSkipHash(
  existing: LocalEntry | null,
  file: LocalFileStat,
): boolean {
  return (
    !!existing &&
    !existing.deleted &&
    !!existing.hash &&
    existing.localMtime === file.mtime &&
    existing.localSize === file.size
  );
}

export function localStateForMatchingHash(
  existing: LocalEntry | null, hash: string, stat: LocalFileStat | null,
): { local: LocalEntry; statChanged: boolean } | null {
  if (!existing || existing.deleted || existing.hash !== hash) return null;
  if (!stat || (existing.localMtime === stat.mtime && existing.localSize === stat.size)) {
    return { local: existing, statChanged: false };
  }
  return {
    local: { ...existing, localMtime: stat.mtime, localSize: stat.size },
    statChanged: true,
  };
}

/** A local-only file can be discarded without queuing a remote deletion. */
export function planServerBackedDelete(base: RemoteEntry | null, path: string, now: number) {
  if (!base || base.revision === 0) return null;

  const local: LocalEntry = {
    entryId: base.entryId,
    path: null,
    blobId: null,
    hash: null,
    deleted: true,
    updatedAt: now,
    localMtime: null,
    localSize: null,
  };
  return { local, mutation: { entryId: base.entryId, base, path, hash: null } };
}

export function planLocalChange(change: LocalChange): LocalAction {
  if (change.kind === "delete") {
    const deletion = planServerBackedDelete(change.base, change.path, change.now);
    return deletion ? { kind: "delete", deletion } : { kind: "forget" };
  }
  const { existing, hash, stat, pending, source, path, base } = change;
  const matched = localStateForMatchingHash(existing, hash, stat);
  if (matched && (source !== "rename" || matched.local.path === path) &&
      (!pending || (pending.op === "upsert" && pending.hash === hash))) {
    return matched.statChanged ? { kind: "refresh", local: matched.local } : { kind: "ignore" };
  }
  return { kind: "upsert", requireBaseBlob: source !== "pull" && shouldRequireBaseBlob(path, base) };
}
