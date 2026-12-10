import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntime } from "../content/content-runtime";
import type { LocalFileStat } from "../vault/stat";
import type { SyncVaultAccess, SyncVaultFile, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";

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
    copyWriter: writer,
  };
}

export function vaultFiles(vault: SyncVaultAccess) {
  const kind = async (path: string) => vault.statKind ? await vault.statKind(path) : await vault.exists(path) ? "file" as const : null;
  return {
    kind,
    folder: async (path: string) => !vault.statKind || await vault.statKind(path) === "folder",
    exists: (path: string) => vault.exists(path),
    size: (path: string) => vault.getFileSize(path),
    comparable: (text: Uint8Array, path: string) => vault.canCompareTextForWrite?.(text, path) !== false,
    atomicWrites: !!vault.atomicWrites,
    createsAtomically: !!vault.writeBytesIfAbsent,
    writer: vault,
    discardStaged: async (id: string) => { await vault.discardStagedWrite?.(id); },
    restoreFiles: async () => { await vault.recoverInterruptedWrites?.(); },
    onlyChild: async (path: string) => !!await vault.isOnlyChild?.(path),
  };
}
