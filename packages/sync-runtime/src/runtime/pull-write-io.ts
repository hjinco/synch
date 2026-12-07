import { LocalFilesChangedError } from "../errors";
import type { WriteRecovery } from "../recovery/journal";
import {
  assertWritableVaultPath, removeVaultPathIfExists, renameVaultPath, writeVaultBinary, writeVaultBytes,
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
    recovery: () => recovery.host(store),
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
