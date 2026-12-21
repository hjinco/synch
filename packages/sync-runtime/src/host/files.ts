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

class DeferredSnapshotError extends Error {}

export type ReadPort = Pick<SyncVaultAccess, "blockReader" | "statFile" | "readBlock">;

export function blockReader(vault: ReadPort) {
  switch (vault.blockReader) {
    case "snapshot": return typeof vault.statFile === "function" ? "snapshot" : undefined;
    case "bounded": return typeof vault.readBlock === "function" ? "bounded" : undefined;
    default: return undefined;
  }
}

type Reader = ReadPort & Pick<SyncVaultAccess, "readBytes" | "isExcludedPath" | "areSameFilePaths"> &
  Partial<Pick<SyncVaultAccess, "getFileSize">>;

// Hashing can transfer ownership to a worker. Check the count first and
// verify the path after the last consumer has returned the buffer.
async function withSnapshot<T>(
  bytes: Uint8Array, before: FileSnapshot,
  current: () => Promise<FileSnapshot | null>, changed: () => Error,
  consume: (bytes: Uint8Array) => Promise<T>, maxBytes?: number,
) {
  if (bytes.length !== before.size) throw changed();
  if (maxBytes !== undefined && bytes.buffer.byteLength > maxBytes) {
    throw new DeferredSnapshotError("Backing buffer exceeds snapshot limit");
  }
  const result = await consume(bytes);
  const after = await current();
  if (!after || before.size !== after.size || before.mtime !== after.mtime || before.ctime !== after.ctime) {
    throw changed();
  }
  return result;
}

export function hashSnapshot(
  runtime: SyncContentRuntime, bytes: Uint8Array, before: FileSnapshot,
  current: () => Promise<FileSnapshot | null>, changed: () => Error,
) {
  return withSnapshot(bytes, before, current, changed, bytes => runtime.hashAndReturnBytes(bytes));
}

async function readVaultFile<T>(
  vault: ReadPort, path: string, read: () => Promise<Uint8Array>,
  consume: (bytes: Uint8Array) => Promise<T>, listed?: FileSnapshot, maxBytes?: number, exact = false,
) {
  const mode = maxBytes === undefined ? undefined : blockReader(vault);
  if (maxBytes !== undefined && !mode) throw new DeferredSnapshotError("File snapshot unavailable");
  if (maxBytes !== undefined && mode === "bounded") {
    const bytes = await vault.readBlock!(path, maxBytes);
    if (bytes.buffer.byteLength > maxBytes) throw new Error("Block exceeds read limit");
    if (exact && bytes.length !== maxBytes) throw new DeferredSnapshotError("File size changed before upload");
    if (listed && bytes.length !== listed.size) throw new LocalFilesChangedError([path]);
    return consume(bytes);
  }
  const stat = vault.statFile?.bind(vault);
  if (!stat) {
    if (maxBytes !== undefined) throw new DeferredSnapshotError("File snapshot unavailable");
    return consume(await read());
  }
  const changed = () => new LocalFilesChangedError([path]);
  const current = await stat(path);
  if (!current || (listed && (listed.size !== current.size || listed.mtime !== current.mtime))) throw changed();
  if (maxBytes !== undefined && (!Number.isSafeInteger(current.size) || current.size < 0 || current.size > maxBytes)) {
    throw new DeferredSnapshotError("File exceeds snapshot limit");
  }
  if (exact && current.size !== maxBytes) throw new DeferredSnapshotError("File size changed before upload");
  const before = { size: current.size, mtime: current.mtime, ctime: current.ctime };
  return withSnapshot(await read(), before, () => stat(path), changed, consume, maxBytes);
}

export function hashVaultFile(
  runtime: SyncContentRuntime, vault: ReadPort,
  path: string, read: () => Promise<Uint8Array>, listed?: FileSnapshot, maxBytes?: number, times?: Float64Array,
) {
  if (!times) return readVaultFile(vault, path, read, bytes => runtime.hashAndReturnBytes(bytes), listed, maxBytes);
  // Keep the same snapshot checks and ownership transfer. The read time
  // includes the two identity checks, but excludes waiting for the digest.
  const start = performance.now();
  let digestMs = 0;
  return readVaultFile(vault, path, read, async bytes => {
    const digest = performance.now();
    const result = await runtime.hashAndReturnBytes(bytes);
    digestMs = performance.now() - digest;
    return result;
  }, listed, maxBytes).then(result => {
    times[0] = Math.max(0, performance.now() - start - digestMs);
    times[1] = digestMs;
    return result;
  });
}

export function fileReads(
  vault: Reader, runtime: SyncContentRuntime, writer?: ConflictFileWriter,
  lookup?: (path: string) => Promise<SyncVaultFile | null>,
) {
  async function snapshot<T>(path: string, limit: number, consume: (bytes: Uint8Array) => Promise<T>, exact = false) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid snapshot limit");
    return readVaultFile(vault, path, () => vault.readBytes(path), consume, undefined, limit, exact);
  }
  return {
    present: async (path: string) => (await lookup?.(path))?.path ?? null,
    stat: async (path: string) => await vault.statFile?.(path) ?? null,
    fileSize: async (path: string) => await vault.getFileSize?.(path) ?? null,
    read: (path: string) => vault.readBytes(path),
    async readUpload(path: string, size: number | undefined, mtime: number | undefined, bounded: boolean) {
      // V2 hosts without snapshot support retain their legacy whole-file reader.
      if (!bounded && vault.blockReader !== "snapshot") return vault.readBytes(path);
      const mode = blockReader(vault);
      if (!mode || size === undefined || !Number.isSafeInteger(size) || size < 0) {
        throw new DeferredSnapshotError("File snapshot unavailable");
      }
      if (mode === "bounded") return snapshot(path, size, async bytes => bytes, true);
      if (mtime === undefined || !Number.isFinite(mtime)) throw new DeferredSnapshotError("Missing file stat");
      return readVaultFile(vault, path, () => vault.readBytes(path), async bytes => bytes, { size, mtime }, size);
    },
    // A stat check cannot enforce readBlock's allocation limit during growth.
    deferredSnapshot: (error: unknown) => error instanceof DeferredSnapshotError,
    // Upload plans require the queued size. Other live checks accept smaller files.
    readSnapshot: (path: string, limit: number, exact = true) => snapshot(path, limit, async bytes => bytes, exact),
    readAndHash: (path: string, maxBytes?: number) => maxBytes === undefined
      ? hashVaultFile(runtime, vault, path, () => vault.readBytes(path))
      : snapshot(path, maxBytes, bytes => runtime.hashAndReturnBytes(bytes)),
    // Hashing may transfer the buffer to a worker. Rust uses the returned bytes.
    hash: (bytes: Uint8Array) => runtime.hashAndReturnBytes(bytes),
    copyWriter: writer,
  };
}

export function vaultFiles(vault: SyncVaultAccess) {
  const kind = async (path: string) => vault.statKind ? await vault.statKind(path) : await vault.exists(path) ? "file" as const : null;
  return {
    blockAccess(operation: string) {
      if (operation === "snapshot") return blockReader(vault) === "snapshot";
      if (operation === "read") return !!blockReader(vault) && typeof vault.readBytes === "function";
      const writes = vault.blockWrites;
      switch (operation) {
        case "create": return writes?.create === true && typeof vault.writeBytesIfAbsent === "function";
        case "replaceBinary": return writes?.replaceBinary === true && typeof vault.replaceBinaryIfUnchanged === "function";
        case "replaceText": return writes?.replaceText === true && typeof vault.writeTextIfUnchanged === "function"
          && typeof vault.canCompareTextForWrite === "function";
        case "rename": return writes?.rename === true && typeof vault.moveVerifiedFile === "function";
        case "remove": return writes?.remove === true && typeof vault.moveVerifiedFile === "function";
        default: return false;
      }
    },
    hasMoveCapture: vault.hasMoveCapture?.bind(vault) ?? (async () => false),
    moveVerifiedFile: vault.moveVerifiedFile?.bind(vault),
    kind,
    folder: async (path: string) => !vault.statKind || await vault.statKind(path) === "folder",
    exists: (path: string) => vault.exists(path),
    verificationSize: async (path: string) => await kind(path) === "file" ? vault.getFileSize(path) : null,
    size: (path: string) => vault.getFileSize(path),
    comparable: (text: string | Uint8Array, path: string) => vault.canCompareTextForWrite?.(text, path) !== false,
    atomicWrites: !!vault.atomicWrites,
    captureReplacements: !!(vault.replaceAttachment && vault.finishReplacement && vault.recoverInterruptedWrites),
    replaceAttachment: vault.replaceAttachment?.bind(vault),
    finishReplacement: vault.finishReplacement?.bind(vault),
    createsAtomically: !!vault.writeBytesIfAbsent,
    writer: vault,
    discardStaged: async (id: string) => { await vault.discardStagedWrite?.(id); },
    interruptedWriteSize: async () => vault.interruptedWriteSize?.(),
    restoreFiles: async (limit?: number) => { await vault.recoverInterruptedWrites?.(limit); },
    onlyChild: async (path: string) => !!await vault.isOnlyChild?.(path),
  };
}
