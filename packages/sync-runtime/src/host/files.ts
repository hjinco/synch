import { keySource } from "../crypto/web-crypto";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncContentRuntime } from "../content/content-runtime";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics, SyncDiagnosticFileDirection } from "../diagnostics/types";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import { removeVaultPathIfExists, renameVaultPath, writeVaultBinaryIfAbsent, writeVaultBytes } from "../vault/vault-writer";

function pathAccess(vault: SyncVaultPathAliases & SyncVaultPathExclusions) {
  return {
    hidden: async (path: string) => !!await vault.isExcludedPath?.(path),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
  };
}

export function transfers(diagnostics: SyncDiagnostics | undefined, direction: SyncDiagnosticFileDirection) {
  return (path: string, size?: number) => new FileTransferLog(diagnostics, direction, path, size ?? null);
}

// Share callbacks, never the current key, token or file contents.
export function localAccess(
  deps: { getRemoteVaultKey(): Uint8Array },
  vault: SyncVaultPathAliases & SyncVaultPathExclusions,
) {
  const keys = keySource(deps);
  const paths = pathAccess(vault);
  const writer = { ...keys, same: paths.same, uuid: () => crypto.randomUUID(), now: () => Date.now() };
  return { keys, paths, writer };
}

interface FileDeps {
  contentRuntime: SyncContentRuntime;
  getRemoteVaultKey(): Uint8Array;
  getSyncToken(): Promise<{ vaultId: string }>;
}

export function fileIO(deps: FileDeps, vault: Pick<SyncVaultAccess, "readBytes" | "isExcludedPath" | "areSameFilePaths">) {
  const runtime = deps.contentRuntime;
  return {
    ...localAccess(deps, vault),
    authorize: async () => (await deps.getSyncToken()).vaultId,
    reads: {
      ...runtime.fileAccess(),
      read: (path: string) => vault.readBytes(path),
      // Hashing may transfer the buffer to a worker. Rust continues with the returned bytes.
      hash: (bytes: Uint8Array) => runtime.hashAndReturnBytes(bytes),
    },
  };
}

function vaultWrites(vault: SyncVaultAccess, gate?: Pick<SyncEventGateLike, "holdPaths">) {
  return {
    suppress: (paths: string[]) => gate?.holdPaths(paths) ?? (() => {}),
    remove: (path: string) => removeVaultPathIfExists(vault, path),
    rename: (from: string, to: string) => renameVaultPath(vault, from, to),
    write: (path: string, bytes: Uint8Array) => writeVaultBytes(vault, path, bytes),
    create: (path: string, bytes: Uint8Array, id: string) => writeVaultBinaryIfAbsent(vault, path, bytes, id),
  };
}

export function vaultIO(deps: FileDeps & {
  vaultAdapter: SyncVaultAccess;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  eventGate?: Pick<SyncEventGateLike, "holdPaths">;
}) {
  const vault = deps.vaultAdapter;
  const io = fileIO(deps, vault);
  return {
    ...io,
    download: (vaultId: string, id: string, beforeRequest?: () => void) =>
      deps.blobClient.downloadBlob(vaultId, id, beforeRequest),
    content: {
      ...io.reads,
      exists: (path: string) => vault.exists(path),
      size: (path: string) => vault.getFileSize(path),
      comparable: (text: Uint8Array, path: string) => vault.canCompareTextForWrite?.(text, path) !== false,
      uuid: io.writer.uuid,
      now: io.writer.now,
    },
    writes: vaultWrites(vault, deps.eventGate),
  };
}

export type VaultIO = ReturnType<typeof vaultIO>;
