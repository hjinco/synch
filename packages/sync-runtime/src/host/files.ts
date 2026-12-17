import { LocalFilesChangedError } from "../errors";
import type { ConflictFileWriter } from "./conflict";
import type { SyncContentRuntime } from "../content/runtime";
import type {
  FileSnapshot,
  SyncVaultAccess,
  SyncVaultFile,
  SyncVaultPathAliases,
  SyncVaultPathExclusions,
} from "./vault-ports";

export function pathAccess(vault: SyncVaultPathAliases & SyncVaultPathExclusions) {
  return {
    aliases: !!vault.areSameFilePaths,
    checkHidden: !!vault.isExcludedPath,
    hidden: async (path: string) => !!await vault.isExcludedPath?.(path),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
  };
}

type Reader = Pick<SyncVaultAccess, "readBytes" | "isExcludedPath" | "areSameFilePaths"> &
  Partial<Pick<SyncVaultAccess, "getFileSize" | "statFile" | "readBlock">>;

// Check the byte count before passing ownership to the worker. A replacement
// can also arrive while the worker hashes the previous contents.
export async function hashSnapshot(
  runtime: SyncContentRuntime, bytes: Uint8Array, before: FileSnapshot,
  current: () => Promise<FileSnapshot | null>, changed: () => Error,
) {
  if (bytes.length !== before.size) throw changed();
  const result = await runtime.hashAndReturnBytes(bytes);
  const after = await current();
  if (!after || before.size !== after.size || before.mtime !== after.mtime || before.ctime !== after.ctime) {
    throw changed();
  }
  return result;
}

export async function hashVaultFile(
  runtime: SyncContentRuntime, vault: Pick<SyncVaultAccess, "statFile">,
  path: string, read: () => Promise<Uint8Array>, listed?: FileSnapshot, maxBytes?: number,
) {
  const stat = vault.statFile?.bind(vault);
  if (!stat) {
    if (maxBytes !== undefined) throw new Error("File snapshot unavailable");
    return runtime.hashAndReturnBytes(await read());
  }
  const changed = () => new LocalFilesChangedError([path]);
  const current = await stat(path);
  if (!current || (listed && (listed.size !== current.size || listed.mtime !== current.mtime))) throw changed();
  if (maxBytes !== undefined && (!Number.isSafeInteger(current.size) || current.size < 0 || current.size > maxBytes)) {
    throw new Error("File exceeds snapshot limit");
  }
  const before = { size: current.size, mtime: current.mtime, ctime: current.ctime };
  return hashSnapshot(runtime, await read(), before, () => stat(path), changed);
}

export function fileReads(
  vault: Reader, runtime: SyncContentRuntime, writer?: ConflictFileWriter,
  lookup?: (path: string) => Promise<SyncVaultFile | null>,
) {
  return {
    present: async (path: string) => (await lookup?.(path))?.path ?? null,
    stat: async (path: string) => await vault.statFile?.(path) ?? null,
    fileSize: async (path: string) => await vault.getFileSize?.(path) ?? null,
    read: (path: string) => vault.readBytes(path),
    // A metadata change needs a verified digest, even on Obsidian hosts
    // without a streaming block reader. Content uploads still require readBlock.
    readAndHash: async (path: string, maxBytes?: number) => {
      if (maxBytes !== undefined && vault.readBlock) {
        const bytes = await vault.readBlock(path, maxBytes);
        if (bytes.length > maxBytes) throw new Error("Block exceeds read limit");
        return runtime.hashAndReturnBytes(bytes);
      }
      return hashVaultFile(runtime, vault, path, () => vault.readBytes(path), undefined, maxBytes);
    },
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
    captureReplacements: !!(vault.replaceAttachment && vault.finishReplacement && vault.recoverInterruptedWrites),
    replaceAttachment: vault.replaceAttachment?.bind(vault),
    finishReplacement: vault.finishReplacement?.bind(vault),
    createsAtomically: !!vault.writeBytesIfAbsent,
    writer: vault,
    discardStaged: async (id: string) => { await vault.discardStagedWrite?.(id); },
    restoreFiles: async () => { await vault.recoverInterruptedWrites?.(); },
    onlyChild: async (path: string) => !!await vault.isOnlyChild?.(path),
  };
}
