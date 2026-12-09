import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntime } from "../content/content-runtime";
import type { LocalFileStat } from "../entries";
import type { TransferLog } from "../diagnostics/types";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess, SyncVaultFile, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import {
  assertWritableVaultPath, ensureParentDirectories, removeVaultPathIfExists, renameVaultPath,
  replaceVaultTextIfUnchanged, writeVaultBinary, writeVaultBinaryIfAbsent, writeVaultBytes,
} from "../vault/vault-writer";

export function pathAccess(vault: SyncVaultPathAliases & SyncVaultPathExclusions) {
  return {
    aliases: !!vault.areSameFilePaths,
    checkHidden: !!vault.isExcludedPath,
    hidden: async (path: string) => !!await vault.isExcludedPath?.(path),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
  };
}

type Reader = Pick<SyncVaultAccess, "readBytes" | "isExcludedPath" | "areSameFilePaths"> &
  Partial<Pick<SyncVaultAccess, "getFileSize">> & { statFile?(path: string): Promise<LocalFileStat | null> };

export function fileReads(
  vault: Reader, runtime: SyncContentRuntime, writer?: ConflictFileWriter,
  lookup?: (path: string) => Promise<SyncVaultFile | null>,
) {
  return {
    ...runtime.fileAccess(),
    present: async (path: string) => (await lookup?.(path))?.path ?? null,
    stat: async (path: string) => await vault.statFile?.(path) ?? null,
    fileSize: async (path: string) => await vault.getFileSize?.(path) ?? null,
    read: (path: string) => vault.readBytes(path),
    // Hashing may transfer the buffer to a worker. Rust uses the returned bytes.
    hash: (bytes: Uint8Array) => runtime.hashAndReturnBytes(bytes),
    async copyFile(from: string, to: string) {
      if (!writer) throw new Error("Conflict file writer is not configured.");
      const bytes = await vault.readBytes(from);
      await ensureParentDirectories(writer, to);
      await writer.writeBinary(to, bytes);
    },
  };
}

export function vaultFiles(vault: SyncVaultAccess, gate?: Pick<SyncEventGateLike, "holdPaths">) {
  const write = (path: string, bytes: Uint8Array) => writeVaultBytes(vault, path, bytes);
  const kind = async (path: string) => vault.statKind ? await vault.statKind(path) : await vault.exists(path) ? "file" as const : null;
  return {
    kind,
    folder: async (path: string) => !vault.statKind || await vault.statKind(path) === "folder",
    exists: (path: string) => vault.exists(path),
    size: (path: string) => vault.getFileSize(path),
    comparable: (text: Uint8Array, path: string) => vault.canCompareTextForWrite?.(text, path) !== false,
    atomicWrites: !!vault.atomicWrites,
    createsAtomically: !!vault.writeBytesIfAbsent,
    suppress: (paths: string[]) => gate?.holdPaths(paths) ?? (() => {}),
    remove: (path: string) => removeVaultPathIfExists(vault, path),
    rename: (from: string, to: string) => renameVaultPath(vault, from, to),
    write,
    writeIfAbsent: (path: string, bytes: Uint8Array, id: string) => writeVaultBinaryIfAbsent(vault, path, bytes, id),
    replaceIfUnchanged: (path: string, expected: Uint8Array, bytes: Uint8Array) => replaceVaultTextIfUnchanged(vault, path, expected, bytes),
    discardStaged: async (id: string) => { await vault.discardStagedWrite?.(id); },
    restoreFiles: async () => { await vault.recoverInterruptedWrites?.(); },
    writable: (path: string) => assertWritableVaultPath(vault, path),
    onlyChild: async (path: string) => !!await vault.isOnlyChild?.(path),
    async respell(from: string, to: string) {
      assertWritableVaultPath(vault, from);
      assertWritableVaultPath(vault, to);
      await vault.rename(from, to);
    },
    writeCopy: (path: string, bytes: Uint8Array) => writeVaultBinary(vault, path, bytes),
    writeFile: (path: string, bytes: Uint8Array, transfer: TransferLog) => transfer.run("write", () => write(path, bytes)),
  };
}
