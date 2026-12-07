import { LocalFilesChangedError } from "../errors";
import type { WriteRecovery } from "../recovery/journal";
import { commitTextMerge } from "../recovery/text-merge";
import {
  assertWritableVaultPath, removeVaultPathIfExists, renameVaultPath, replaceVaultTextIfUnchanged,
  writeVaultBinary, writeVaultBytes,
} from "../vault/vault-writer";
import type { ApplyIO } from "../wasm/pull-ports";
import { diskHash, type PullPayload } from "./pull-content";
import type { PullDeps, SyncPullStore } from "./pull-deps";

export function pullWriteIO(
  deps: PullDeps, store: SyncPullStore, recovery: WriteRecovery,
  payload: PullPayload, check: () => void,
): ApplyIO {
  const vault = deps.vaultAdapter;
  const { reservation } = payload;
  return {
    remote: id => store.getRemoteStateById(id),
    local: id => store.getLocalStateById(id),
    dirty: id => store.getDirtyEntryMutation(id),
    saveRemote: row => store.applyRemoteState(row),
    restoreLocal: row => store.applyLocalState(row),
    restoreDirty: row => store.markEntryDirty(row),
    releaseRemotePath: row => store.applyRemoteState({ ...row, path: row.deleted ? row.path : null }),
    clearRemote: id => store.clearRemoteState(id),
    clearLocal: id => store.clearLocalState(id),
    clearDirty: mutationId => store.clearDirtyEntryByMutationId(mutationId),
    deleteEntry: id => store.deleteEntry(id),
    upsert: (row, localPath) => store.upsertEntry(row, localPath ?? undefined),
    hidden: async path => !!await vault.isExcludedPath?.(path),
    hash: path => diskHash(deps, path, reservation),
    remove: path => removeVaultPathIfExists(vault, path),
    moveFile: (from, to) => renameVaultPath(vault, from, to),
    writable: path => assertWritableVaultPath(vault, path),
    onlyChild: async path => !!await vault.isOnlyChild?.(path),
    async respell(from, to) {
      assertWritableVaultPath(vault, from);
      assertWritableVaultPath(vault, to);
      await vault.rename(from, to);
    },
    destination(id) {
      const { finalPath, hash } = payload.blob(id).plan;
      return { path: finalPath, hash };
    },
    async conflictCopy(path) {
      const bytes = payload.copies.get(path);
      if (!bytes) throw new Error("Missing conflict copy");
      await writeVaultBinary(vault, path, bytes);
    },
    journal(id, expected, pending, localPath, text) {
      const blob = payload.blob(id);
      return recovery.downloads.install(store, blob, {
        expectedHash: expected, pendingMutationId: pending, text,
        mergeSource: blob.merge?.kind === "remote-text" ? blob.merge.sourceText : undefined,
        localPath: localPath ?? undefined,
      }, reservation);
    },
    async replace(id, local) {
      const { plan, transfer, bytes, merge } = payload.blob(id);
      if (!merge || merge.kind === "keep-source" || local !== (merge.kind === "local")) {
        throw new Error("Missing conditional pull write");
      }
      if (merge.kind === "local") await store.textMerges.put(merge.intent);
      const replacement = merge.kind === "local" ? merge.bytes : bytes;
      const installed = await transfer.run("write", () =>
        replaceVaultTextIfUnchanged(vault, plan.finalPath, merge.sourceText, replacement), written => written);
      if (!installed) {
        if (merge.kind === "local") await store.textMerges.remove(id);
        throw new LocalFilesChangedError([plan.finalPath]);
      }
      if (merge.kind === "local") await store.textMerges.put({ ...merge.intent, installed: true });
    },
    async install(id) {
      const { plan, transfer, bytes } = payload.blob(id);
      await transfer.run("write", () => writeVaultBytes(vault, plan.finalPath, bytes));
    },
    async preserve(id) {
      const { merge } = payload.blob(id);
      if (merge?.kind !== "keep-source") throw new Error("Missing preserved merge");
      await store.textMerges.put(merge.intent);
      const replay = recovery.merges.open(store, merge.intent, reservation, merge.merged);
      return { ...replay, path: merge.intent.path, hash: merge.merged.hash };
    },
    commitMerge(id) {
      const { merge } = payload.blob(id);
      if (merge?.kind !== "local") throw new Error("Missing local merge");
      return commitTextMerge(store, merge.intent);
    },
    suppress: paths => deps.eventGate?.holdPaths(paths) ?? (() => {}),
    check,
    started: ({ operation, path }) => deps.onFileSyncStarted?.({ operation, path }),
    completed: file => deps.onFileSyncCompleted?.(file),
    conflict: event => deps.onConflict?.(event),
    failed: ({ operation, path }) => deps.onFileSyncFailed?.({ operation, path, reason: "apply_failed" }),
    changed: paths => new LocalFilesChangedError(paths),
    invalidate: () => recovery.invalidate(store),
    cleanup: id => store.textMerges.remove(id),
    queued: () => deps.onLocalMutationQueued?.(),
  };
}
