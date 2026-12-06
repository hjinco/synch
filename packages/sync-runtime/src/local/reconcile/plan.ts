import type { MissingFile, ReconcileAction, ReconcileInput, ScanFile } from "./types";
import { shouldRequireBaseBlob } from "../../rules/text-merge-policy";
import { canSkipHash } from "../../entries";
import { localStateForMatchingHash, planServerBackedDelete } from "./local";

function needsUpsert(file: ScanFile) {
  const { existing } = file;
  return !!existing && (existing.path !== file.path || existing.deleted || file.pendingDelete);
}

export function filesToHash(files: readonly ScanFile[]) {
  return files.filter(file => needsUpsert(file) || !canSkipHash(file.existing, file));
}

export function planReconcile(input: ReconcileInput): ReconcileAction[] {
  const candidates = new Map<string, MissingFile[]>();
  for (const entry of input.missing) {
    const hash = entry.local.hash;
    if (!hash) continue;
    const bucket = candidates.get(hash) ?? [];
    bucket.push(entry);
    candidates.set(hash, bucket);
  }

  const reused = new Set<string>();
  const actions: ReconcileAction[] = [];
  for (const file of input.files) {
    const { existing, path, hash } = file;
    const matched = !needsUpsert(file) && localStateForMatchingHash(existing, hash, file);
    if (matched) {
      actions.push({ kind: "refresh", local: matched.local });
      continue;
    }
    // A known path owner takes precedence over an identical missing file.
    const rename = existing || file.base ? null : candidates.get(hash)?.shift() ?? null;
    if (rename) reused.add(rename.local.entryId);
    const previous = existing ?? rename?.local ?? null;
    const base = rename?.base ?? file.base;
    actions.push({ kind: "upsert", path, hash, previous, base, requireBaseBlob: shouldRequireBaseBlob(path, base) });
  }
  for (const { local: { entryId, path }, base } of input.missing) {
    if (!path || reused.has(entryId)) continue;
    const deletion = planServerBackedDelete(base, path, input.now);
    actions.push(deletion ? { kind: "delete", deletion } : { kind: "forget", entryId });
  }
  return actions;
}
