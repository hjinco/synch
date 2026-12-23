import type { HashedBytes } from "../content/content";
import {
  checkStat,
  DeferredSnapshotError,
  keepBytes,
  mismatch,
  overLimit,
  SnapshotMismatch,
  withSnapshot,
  type HashSnapshot,
  type SnapshotBytes,
  type SnapshotLog,
  type SnapshotOptions,
  type SnapshotRead,
} from "./snapshot";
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
    hidden: async (path: string) => !!(await vault.isExcludedPath?.(path)),
    same: async (a: string, b: string) => !!(await vault.areSameFilePaths?.(a, b)),
  };
}

export type ReadPort = Pick<SyncVaultAccess, "blockReader" | "statFile" | "readBlock">;

export function blockReader(vault: ReadPort) {
  switch (vault.blockReader) {
    case "snapshot":
      return typeof vault.statFile === "function" ? "snapshot" : undefined;
    case "bounded":
      return typeof vault.readBlock === "function" ? "bounded" : undefined;
    default:
      return undefined;
  }
}

type Reader = ReadPort &
  Pick<SyncVaultAccess, "readBytes" | "isExcludedPath" | "areSameFilePaths"> &
  Partial<Pick<SyncVaultAccess, "getFileSize">>;

async function readVaultFile<T extends SnapshotBytes = HashedBytes>(
  vault: ReadPort,
  source: SnapshotRead,
  read: () => Promise<Uint8Array>,
  options: SnapshotOptions<T> & { listed?: FileSnapshot; exact?: boolean },
) {
  const { path } = source;
  const { listed, maxBytes, exact, consume = options.hash } = options;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
    throw new Error("Invalid snapshot limit");
  const mode = maxBytes === undefined ? undefined : blockReader(vault);
  if (maxBytes !== undefined && !mode) throw new DeferredSnapshotError("File snapshot unavailable");
  if (maxBytes !== undefined && mode === "bounded") {
    const bytes = await vault.readBlock!(path, maxBytes);
    if (bytes.buffer.byteLength > maxBytes) throw new Error("Block exceeds read limit");
    const expectedSize = exact ? maxBytes : listed?.size;
    if (expectedSize !== undefined && bytes.length !== expectedSize) {
      throw mismatch(source, { check: "byte_count", expectedSize, bytesRead: bytes.length });
    }
    return consume(bytes);
  }
  const stat = vault.statFile?.bind(vault);
  if (!stat) {
    if (maxBytes !== undefined) throw new DeferredSnapshotError("File snapshot unavailable");
    return consume(await read());
  }
  const current = await stat(path);
  if (!current)
    throw mismatch(source, { check: "missing", expectedSize: listed?.size ?? maxBytes });
  if (listed) checkStat(source, "listing", listed, current);
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(current.size) || current.size < 0 || current.size > maxBytes)
  ) {
    throw overLimit(source, maxBytes, { actualSize: current.size });
  }
  if (exact && current.size !== maxBytes) {
    throw mismatch(source, {
      check: "before_read",
      expectedSize: maxBytes,
      actualSize: current.size,
    });
  }
  const before = { size: current.size, mtime: current.mtime, ctime: current.ctime };
  return withSnapshot(source, before, () => stat(path), read, options);
}

export function hashVaultFile(
  runtime: SyncContentRuntime,
  vault: ReadPort,
  source: SnapshotRead,
  read: () => Promise<Uint8Array>,
  listed?: FileSnapshot,
  maxBytes?: number,
  times?: Float64Array,
) {
  const digest: HashSnapshot = (bytes) => runtime.hashAndReturnBytes(bytes);
  if (!times) return readVaultFile(vault, source, read, { hash: digest, listed, maxBytes });
  const start = performance.now();
  let digestMs = 0;
  const timed: HashSnapshot = async (bytes) => {
    const started = performance.now();
    const result = await digest(bytes);
    digestMs += performance.now() - started;
    return result;
  };
  return readVaultFile(vault, source, read, { hash: timed, listed, maxBytes }).then((result) => {
    times[0] = Math.max(0, performance.now() - start - digestMs);
    times[1] = digestMs;
    return result;
  });
}

export function fileReads(
  vault: Reader,
  runtime: SyncContentRuntime,
  writer?: ConflictFileWriter,
  lookup?: (path: string) => Promise<SyncVaultFile | null>,
  diagnostics?: SnapshotLog,
) {
  const hash: HashSnapshot = (bytes) => runtime.hashAndReturnBytes(bytes);
  async function snapshot(
    stage: SnapshotRead["stage"],
    path: string,
    limit: number,
    exact = false,
    listed?: FileSnapshot,
  ) {
    const result = await readVaultFile(
      vault,
      { stage, path, diagnostics },
      () => vault.readBytes(path),
      {
        hash,
        consume: keepBytes,
        listed,
        maxBytes: limit,
        exact,
      },
    );
    return result.bytes;
  }
  return {
    present: async (path: string) => (await lookup?.(path))?.path ?? null,
    stat: async (path: string) => (await vault.statFile?.(path)) ?? null,
    fileSize: async (path: string) => (await vault.getFileSize?.(path)) ?? null,
    read: (path: string) => vault.readBytes(path),
    async readUpload(
      path: string,
      size: number | undefined,
      mtime: number | undefined,
      bounded: boolean,
    ) {
      // V2 hosts without snapshot support retain their legacy whole-file reader.
      if (!bounded && vault.blockReader !== "snapshot") return vault.readBytes(path);
      const mode = blockReader(vault);
      if (!mode || size === undefined || !Number.isSafeInteger(size) || size < 0) {
        throw new DeferredSnapshotError("File snapshot unavailable");
      }
      if (mode === "bounded") return snapshot("upload", path, size, true);
      if (mtime === undefined || !Number.isFinite(mtime))
        throw new DeferredSnapshotError("Missing file stat");
      return snapshot("upload", path, size, false, { size, mtime });
    },
    // A stat check cannot enforce readBlock's allocation limit during growth.
    isSnapshotMismatch: (error: unknown) => error instanceof SnapshotMismatch,
    deferredSnapshot: (error: unknown) =>
      error instanceof DeferredSnapshotError || error instanceof SnapshotMismatch,
    // Upload plans require the queued size. Other live checks accept smaller files.
    readSnapshot: (path: string, limit: number, exact = true) =>
      snapshot(exact ? "upload" : "verify", path, limit, exact),
    readAndHash: (path: string, maxBytes?: number) =>
      readVaultFile(vault, { stage: "verify", path, diagnostics }, () => vault.readBytes(path), {
        hash,
        maxBytes,
      }),
    // Hashing may transfer the buffer to a worker. Rust uses the returned bytes.
    hash: (bytes: Uint8Array) => runtime.hashAndReturnBytes(bytes),
    copyWriter: writer,
  };
}

export function vaultFiles(vault: SyncVaultAccess) {
  const kind = async (path: string) =>
    vault.statKind
      ? await vault.statKind(path)
      : (await vault.exists(path))
        ? ("file" as const)
        : null;
  return {
    blockAccess(operation: string) {
      if (operation === "snapshot") return blockReader(vault) === "snapshot";
      if (operation === "read")
        return !!blockReader(vault) && typeof vault.readBytes === "function";
      const writes = vault.blockWrites;
      switch (operation) {
        case "create":
          return writes?.create === true && typeof vault.writeBytesIfAbsent === "function";
        case "replaceBinary":
          return (
            writes?.replaceBinary === true && typeof vault.replaceBinaryIfUnchanged === "function"
          );
        case "replaceText":
          return (
            writes?.replaceText === true &&
            typeof vault.writeTextIfUnchanged === "function" &&
            typeof vault.canCompareTextForWrite === "function"
          );
        case "rename":
          return writes?.rename === true && typeof vault.moveVerifiedFile === "function";
        case "restoreCapture":
          return (
            writes?.restoreCapture === true &&
            writes.rename === true &&
            writes.remove === true &&
            typeof vault.moveVerifiedFile === "function"
          );
        case "remove":
          return writes?.remove === true && typeof vault.moveVerifiedFile === "function";
        default:
          return false;
      }
    },
    hasMoveCapture: vault.hasMoveCapture?.bind(vault) ?? (async () => false),
    moveVerifiedFile: vault.moveVerifiedFile?.bind(vault),
    kind,
    folder: async (path: string) => !vault.statKind || (await vault.statKind(path)) === "folder",
    exists: (path: string) => vault.exists(path),
    verificationSize: async (path: string) =>
      (await kind(path)) === "file" ? vault.getFileSize(path) : null,
    size: (path: string) => vault.getFileSize(path),
    comparable: (text: string | Uint8Array, path: string) =>
      vault.canCompareTextForWrite?.(text, path) !== false,
    atomicWrites: !!vault.atomicWrites,
    captureReplacements: !!(
      vault.replaceAttachment &&
      vault.finishReplacement &&
      vault.recoverInterruptedWrites
    ),
    replaceAttachment: vault.replaceAttachment?.bind(vault),
    finishReplacement: vault.finishReplacement?.bind(vault),
    createsAtomically: !!vault.writeBytesIfAbsent,
    writer: vault,
    discardStaged: async (id: string) => {
      await vault.discardStagedWrite?.(id);
    },
    interruptedWriteSize: async () => vault.interruptedWriteSize?.(),
    restoreFiles: async (limit?: number) => {
      await vault.recoverInterruptedWrites?.(limit);
    },
    onlyChild: async (path: string) => !!(await vault.isOnlyChild?.(path)),
  };
}
