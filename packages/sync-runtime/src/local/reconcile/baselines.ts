import type { ScanEntry, BaselineUpdate } from "./types";
import { runPlan } from "../../wasm/runtime";
import { flag, index, list, record } from "../../wasm/values";

function paths({ entryId, local, remote }: ScanEntry) {
  return {
    entryId,
    localPath: local && !local.deleted ? local.path : null,
    remotePath: remote && !remote.deleted ? remote.path : null,
    revision: remote?.revision ?? null,
  };
}

export function restoreScanBaselines(
  excluded: readonly ScanEntry[],
  entries: readonly ScanEntry[],
): BaselineUpdate[] {
  if (!excluded.length) return [];
  const plan = runPlan("restoreScanBaselines", { excluded: excluded.map(paths), entries: entries.map(paths) });
  return list(plan).map((value): BaselineUpdate => {
    const action = record(value);
    const i = index(action.index, excluded.length + entries.length);
    const { entryId, remote } = i < excluded.length ? excluded[i] : entries[i - excluded.length];
    if (flag(action.deleteEntry)) return { entryId, deleteEntry: true };
    if (!remote) throw new Error("Missing remote scan baseline");
    return {
      entryId, clearDirty: true,
      local: {
        entryId: remote.entryId, path: remote.path, blobId: remote.blobId, hash: remote.hash,
        deleted: remote.deleted, updatedAt: remote.updatedAt, localMtime: null, localSize: null,
      },
    };
  });
}
