import { keySource } from "../crypto/web-crypto";
import type { SyncContentRuntime } from "../content/content-runtime";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics, SyncDiagnosticFileDirection } from "../diagnostics/types";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultAccess, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import { removeVaultPathIfExists, renameVaultPath, writeVaultBinaryIfAbsent, writeVaultBytes } from "../vault/vault-writer";

export function pathAccess(vault: SyncVaultPathAliases & SyncVaultPathExclusions) {
  return {
    hidden: async (path: string) => !!await vault.isExcludedPath?.(path),
    same: async (a: string, b: string) => !!await vault.areSameFilePaths?.(a, b),
  };
}

export function transfers(diagnostics: SyncDiagnostics | undefined, direction: SyncDiagnosticFileDirection) {
  return (path: string, size?: number) => new FileTransferLog(diagnostics, direction, path, size ?? null);
}

export function fileContent(runtime: SyncContentRuntime, vault: Pick<SyncVaultAccess, "readBytes">) {
  return {
    ...runtime.fileAccess(),
    read: (path: string) => vault.readBytes(path),
    // Hashing may transfer the buffer to a worker. Rust continues with the returned bytes.
    hash: (bytes: Uint8Array) => runtime.hashAndReturnBytes(bytes),
  };
}

function vaultContent(runtime: SyncContentRuntime, vault: SyncVaultAccess) {
  const files = fileContent(runtime, vault);
  return {
    ...files,
    exists: (path: string) => vault.exists(path),
    size: (path: string) => vault.getFileSize(path),
    comparable: (text: Uint8Array, path: string) => vault.canCompareTextForWrite?.(text, path) !== false,
    uuid: (): string => crypto.randomUUID(),
    now: () => Date.now(),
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

export function vaultIO(deps: {
  vaultAdapter: SyncVaultAccess;
  contentRuntime: SyncContentRuntime;
  getRemoteVaultKey(): Uint8Array;
  eventGate?: Pick<SyncEventGateLike, "holdPaths">;
}) {
  const vault = deps.vaultAdapter;
  return {
    keys: keySource(deps),
    paths: pathAccess(vault),
    content: vaultContent(deps.contentRuntime, vault),
    writes: vaultWrites(vault, deps.eventGate),
  };
}

export type VaultIO = ReturnType<typeof vaultIO>;
