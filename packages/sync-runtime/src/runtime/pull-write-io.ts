import { LocalFilesChangedError } from "../errors";
import type { WriteRecovery } from "../recovery/journal";
import { commitTextMerge } from "../recovery/text-merge";
import {
  assertWritableVaultPath, removeVaultPathIfExists, renameVaultPath, replaceVaultTextIfUnchanged,
  writeVaultBinary, writeVaultBytes,
} from "../vault/vault-writer";
import type { PullContent } from "../wasm/bindings.js";
import type { ApplyIO } from "../wasm/pull-ports";
import type { PullDeps, SyncPullStore } from "./pull-deps";

/** Vault and journal writes. Rust holds the content and decides each write. */
export function pullWriteIO(
  deps: PullDeps, store: SyncPullStore, recovery: WriteRecovery,
  content: () => PullContent, slot: number, check: () => void,
): ApplyIO {
  const vault = deps.vaultAdapter;
  return {
    tables: store,
    content,
    slot,
    hidden: async path => !!await vault.isExcludedPath?.(path),
    remove: path => removeVaultPathIfExists(vault, path),
    moveFile: (from, to) => renameVaultPath(vault, from, to),
    writable: path => assertWritableVaultPath(vault, path),
    onlyChild: async path => !!await vault.isOnlyChild?.(path),
    async respell(from, to) {
      assertWritableVaultPath(vault, from);
      assertWritableVaultPath(vault, to);
      await vault.rename(from, to);
    },
    writeCopy: (path, bytes) => writeVaultBinary(vault, path, bytes),
    writeFile: (path, bytes, transfer) => transfer.run("write", () => writeVaultBytes(vault, path, bytes)),
    journalWrite: (write, install, reservation) => recovery.downloads.install(store, write, {
      ...install, localPath: install.localPath ?? undefined,
    }, reservation),
    async replaceText(path, source, bytes, intent, transfer) {
      if (intent) await store.textMerges.put(intent);
      const installed = await transfer.run("write", () =>
        replaceVaultTextIfUnchanged(vault, path, source, bytes), written => written);
      if (!installed) {
        if (intent) await store.textMerges.remove(intent.entryId);
        throw new LocalFilesChangedError([path]);
      }
      if (intent) await store.textMerges.put({ ...intent, installed: true });
    },
    async preserveMerge(intent, merged, reservation) {
      await store.textMerges.put(intent);
      const replay = recovery.merges.open(store, intent, reservation, merged);
      return { ...replay, path: intent.path, hash: merged.hash };
    },
    commitMerge: intent => commitTextMerge(store, intent),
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
