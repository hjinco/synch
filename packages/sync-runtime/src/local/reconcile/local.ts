import type { LocalAction, LocalChange } from "./types";
import { shouldRequireBaseBlob } from "../../rules/text-merge-policy";
import type { LocalEntry, LocalFileStat, RemoteEntry } from "../../entries";
import { runPlan } from "../../wasm/runtime";
import { flag, record } from "../../wasm/values";

export function withStat(local: LocalEntry, stat: LocalFileStat): LocalEntry {
  return { ...local, localMtime: stat.mtime, localSize: stat.size };
}

export function buildDeletion(base: RemoteEntry, path: string, now: number) {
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
    const { base, path, now } = change;
    const action = record(runPlan("planLocalChange", { kind: "delete", baseRevision: base?.revision ?? null }));
    if (action.kind === "forget") return { kind: "forget" };
    if (action.kind !== "delete" || !base) throw new Error("Invalid local deletion");
    return { kind: "delete", deletion: buildDeletion(base, path, now) };
  }

  const { existing, hash, stat, pending, source, path, base } = change;
  const action = record(runPlan("planLocalChange", {
    kind: "upsert", source, hash, pending,
    existingHash: existing && !existing.deleted ? existing.hash : null,
    samePath: existing?.path === path,
    statChanged: !!existing && !!stat && (existing.localMtime !== stat.mtime || existing.localSize !== stat.size),
    needsMergeBase: shouldRequireBaseBlob(path, base),
  }));
  switch (action.kind) {
    case "ignore": return { kind: "ignore" };
    case "refresh":
      if (!existing || !stat) throw new Error("Invalid local refresh");
      return { kind: "refresh", local: withStat(existing, stat) };
    case "upsert": return { kind: "upsert", requireBaseBlob: flag(action.requireBaseBlob) };
    default: throw new Error("Unknown local change action");
  }
}
