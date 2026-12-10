import type { LocalReader, SyncContentRuntimeDeps } from "../content/runtime";
import { readNativeFile } from "../content/native-files";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { LocalFileStat, SyncVaultFile, SyncVaultScanner } from "./vault-ports";
import { wasmPath } from "../rules/wasm-path";
import { pathAccess } from "./files";

export interface ChangedFile {
  readBytes: () => Promise<Uint8Array>;
  readonly stat?: LocalFileStat;
  currentFile?: () => LocalFileStat & { path: string };
}

export type LocalChangeEvent =
  | { operation: "create" | "modify"; path: string; file: ChangedFile }
  | { operation: "delete"; path: string }
  | { operation: "rename"; oldPath: string; path: string; fromIncluded: boolean; file: ChangedFile | null }
  // A path watcher must inspect the filesystem in event order. Null skips the event.
  | { operation: "watch"; path: string; inspect(): Promise<ChangedFile | "missing" | null> };

export type LocalChangeResult = "queued" | "untracked-delete" | "ignored";

type Listed = LocalFileStat & { path: string; handle: number };
type ScanIO = LocalReader & {
  files(config: boolean, offset: number, count: number): Promise<Listed[]>;
  lookup(path: string): Promise<Listed | null>;
}
export interface ScanResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}
export interface SyncResult {
  scan: ScanResult;
  complete: boolean;
}

export interface ScanDeps extends SyncContentRuntimeDeps {
  hashConcurrency?: number;
  scanner: SyncVaultScanner;
  diagnostics?: Pick<SyncDiagnostics, "record">;
}

export type ReconcileOnceResult = ScanResult;

export function listing(deps: ScanDeps, configFiles?: () => Promise<SyncVaultFile[]>) {
  const { scanner } = deps;
  return {
    ...pathAccess(scanner),
    lookup: !!scanner.lookupFile,
    hashConcurrency: deps.hashConcurrency,
    deleted(paths: string[]) {
      for (const path of paths) {
        deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
      }
    },
    async list(): Promise<ScanIO> {
      const listed = await scanner.listFiles();
      const config = await configFiles?.() ?? [];
      // Each lookup may return a different receiver for the same spelling.
      // Keep the exact handle Rust selects until hashing completes.
      const handles: SyncVaultFile[] = [];
      const describe = (file: SyncVaultFile) => ({
        path: wasmPath(file.path), mtime: file.mtime, size: file.size, handle: handles.push(file) - 1,
      });
      const vaultFiles = listed.map(describe);
      const settings = config.map(describe);
      return {
        files: async (config, offset, count) => (config ? settings : vaultFiles).slice(offset, offset + count),
        async lookup(path) {
          const file = await scanner.lookupFile?.(path);
          return file ? describe(file) : null;
        },
        ...deps.contentRuntime.localReader(handle => handles[handle].readBytes()),
      };
    },
  };
}

export function openEvent({ contentRuntime }: SyncContentRuntimeDeps, file: ChangedFile | null) {
  const initial = file?.stat;
  const currentFile = file?.currentFile;
  const readBytes = file?.readBytes;
  return {
    initial: initial && { size: initial.size, mtime: initial.mtime },
    tracksPath: !!currentFile,
    current() {
      if (!currentFile) return undefined;
      const { path, size, mtime } = currentFile();
      return { path: wasmPath(path), size, mtime };
    },
    native: () => contentRuntime.openNativeReader(),
    readStream: readNativeFile,
    async hashBuffered() {
      if (!readBytes) throw new Error("Missing local file reader.");
      return (await contentRuntime.hashAndReturnBytes(await readBytes())).hash;
    },
  };
}
