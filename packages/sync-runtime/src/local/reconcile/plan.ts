import type { ReconcileAction, ReconcileInput, ScanFile } from "./types";
import { shouldRequireBaseBlob } from "../../rules/text-merge-policy";
import { canSkipHash } from "../../entries";
import { buildDeletion, withStat } from "./local";
import { runPlan } from "../../wasm/runtime";
import { index, list, record } from "../../wasm/values";

function needsUpsert(file: ScanFile) {
  const { existing } = file;
  return !!existing && (existing.path !== file.path || existing.deleted || file.pendingDelete);
}

export function filesToHash(files: readonly ScanFile[]) {
  return files.filter(file => needsUpsert(file) || !canSkipHash(file.existing, file));
}

export function planReconcile({ files, missing, now }: ReconcileInput): ReconcileAction[] {
  // Keep full records in the scan snapshot. Rust only needs identity and hash evidence.
  const scan = {
    files: files.map(file => ({
      hash: file.hash,
      matchingPathHash: needsUpsert(file) ? null : file.existing?.hash ?? null,
      hasOwner: !!(file.existing || file.base),
    })),
    missing: missing.map(({ local, base }) => ({
      entryId: local.entryId, hash: local.hash, hasPath: !!local.path, baseRevision: base?.revision ?? null,
    })),
  };
  return list(runPlan("planReconcile", scan)).map((value): ReconcileAction => {
    const action = record(value);
    switch (action.kind) {
      case "refresh": {
        const file = files[index(action.file, files.length)];
        if (!file.existing) throw new Error("Invalid reconcile refresh");
        return { kind: "refresh", local: withStat(file.existing, file) };
      }
      case "upsert": {
        const file = files[index(action.file, files.length)];
        const rename = action.rename === null ? null : missing[index(action.rename, missing.length)];
        const { path, hash } = file;
        const previous = file.existing ?? rename?.local ?? null;
        const base = rename?.base ?? file.base;
        return { kind: "upsert", path, hash, previous, base, requireBaseBlob: shouldRequireBaseBlob(path, base) };
      }
      case "forget":
        return { kind: "forget", entryId: missing[index(action.missing, missing.length)].local.entryId };
      case "delete": {
        const entry = missing[index(action.missing, missing.length)];
        const base = entry.base;
        if (!entry.local.path || !base) throw new Error("Invalid reconcile deletion");
        return { kind: "delete", deletion: buildDeletion(base, entry.local.path, now) };
      }
      default:
        throw new Error("Unknown reconcile action");
    }
  });
}
