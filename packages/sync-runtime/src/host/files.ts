import type { ContentReservation, SyncContentRuntime } from "../content/content-runtime";
import type { SyncStore } from "../store/ports";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics, SyncDiagnosticFileDirection } from "../diagnostics/types";
import type { CachedSyncBlobRow } from "../store/records";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import { removeVaultPathIfExists, renameVaultPath, writeVaultBinaryIfAbsent, writeVaultBytes } from "../vault/vault-writer";

export function pathAccess(vault: SyncVaultPathAliases & SyncVaultPathExclusions) {
  return {
    hidden: async (path: string) => !!await vault.isExcludedPath?.(path),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
  };
}

export function transfers(
  runtime: SyncContentRuntime, diagnostics: SyncDiagnostics | undefined, direction: SyncDiagnosticFileDirection,
) {
  return {
    reserve: (bytes: number) => runtime.reserve(bytes),
    transfer: (path: string, size?: number) => new FileTransferLog(diagnostics, direction, path, size ?? null),
  };
}

export function fileContent(runtime: SyncContentRuntime, vault: Pick<SyncVaultAccess, "readBytes">) {
  return {
    read: (path: string) => vault.readBytes(path),
    // Hashing may transfer the buffer to a worker. Rust continues with the returned bytes.
    hash: (bytes: Uint8Array) => runtime.hashAndReturnBytes(bytes),
  };
}

export function vaultContent(
  runtime: SyncContentRuntime, vault: SyncVaultAccess, store: Pick<SyncStore, "getBlob" | "putBlob">,
) {
  const files = fileContent(runtime, vault);
  return {
    ...files,
    exists: (path: string) => vault.exists(path),
    size: (path: string) => vault.getFileSize(path),
    hashFile: (path: string, size: number, reservation: ContentReservation) =>
      runtime.hashFile(path, size, () => files.read(path), reservation),
    comparable: (text: Uint8Array, path: string) => vault.canCompareTextForWrite?.(text, path) !== false,
    cached: (id: string) => store.getBlob(id),
    cache: (blob: CachedSyncBlobRow) => store.putBlob(blob),
    uuid: (): string => crypto.randomUUID(),
    now: () => Date.now(),
  };
}

export function vaultWrites(vault: SyncVaultAccess, gate?: Pick<SyncEventGateLike, "holdPaths">) {
  return {
    suppress: (paths: string[]) => gate?.holdPaths(paths) ?? (() => {}),
    remove: (path: string) => removeVaultPathIfExists(vault, path),
    rename: (from: string, to: string) => renameVaultPath(vault, from, to),
    write: (path: string, bytes: Uint8Array) => writeVaultBytes(vault, path, bytes),
    create: (path: string, bytes: Uint8Array, id: string) => writeVaultBinaryIfAbsent(vault, path, bytes, id),
  };
}
