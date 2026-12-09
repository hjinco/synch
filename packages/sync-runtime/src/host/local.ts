import type { LocalReader, SyncContentRuntimeDeps } from "../content/content-runtime";
import { readNativeFile, type NativeFileAccess } from "../content/native-files";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { LocalFileStat } from "../entries";
import { wasmPath } from "../rules/wasm-path";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultFile, SyncVaultScanner } from "../vault/ports";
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

interface EventIO {
  native(): Promise<NativeFileAccess | undefined>;
  suppressed(path: string): boolean;
  initialSize: number;
  readFile(native?: NativeFileAccess): Promise<{ hash: string; stat: LocalFileStat | null }>;
}

type Listed = LocalFileStat & { path: string; handle: number };
type ScanIO = LocalReader & {
  files(offset: number, count: number): Promise<Listed[]>;
  hidden(path: string): Promise<boolean>;
  lookup(path: string): Promise<Listed | null>;
}
export interface ScanResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}
export interface ScanDeps extends SyncContentRuntimeDeps {
  hashConcurrency?: number;
  scanner: SyncVaultScanner;
  diagnostics?: Pick<SyncDiagnostics, "record">;
}

export type ReconcileOnceResult = ScanResult;

export function listing(deps: ScanDeps, extraFiles?: () => Promise<SyncVaultFile[]>) {
  const { scanner } = deps;
  const paths = pathAccess(scanner);
  return {
    ...paths,
    lookup: !!scanner.lookupFile,
    hashConcurrency: deps.hashConcurrency,
    deleted(paths: string[]) {
      for (const path of paths) {
        deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
      }
    },
    async list(): Promise<ScanIO> {
      const listed = await scanner.listFiles();
      const all = extraFiles ? [...listed, ...await extraFiles()] : listed;
      const files = new Map(all.map(file => [file.path, file]));
      // Each lookup can return a new file object even when its spelling is unchanged.
      // Keep the exact receiver selected by the scan until hashing completes.
      const handles: SyncVaultFile[] = [];
      const describe = (file: SyncVaultFile) => ({
        path: wasmPath(file.path), mtime: file.mtime, size: file.size, handle: handles.push(file) - 1,
      });
      const listing = Array.from(files.values(), describe);
      return {
        hidden: paths.hidden,
        files: async (offset, count) => listing.slice(offset, offset + count),
        async lookup(path) {
          const file = await scanner.lookupFile?.(path);
          return file ? describe(file) : null;
        },
        ...deps.contentRuntime.localReader(handle => handles[handle].readBytes()),
      };
    },
  };
}

export interface EventDeps extends SyncContentRuntimeDeps {
  eventGate?: Pick<SyncEventGateLike, "isSuppressed">;
}

export function openEvent(deps: EventDeps, file: ChangedFile | null): EventIO {
  const runtime = deps.contentRuntime;
  const initial = file?.stat;
  const currentFile = file?.currentFile;
  const readBytes = file?.readBytes;
  return {
    suppressed: path => !!deps.eventGate?.isSuppressed(path),
    initialSize: initial?.size ?? 0,
    native: async () => currentFile ? runtime.openNativeReader() : undefined,
    async readFile(native) {
      // Keep the event paths for identity. A queued rename can move the live file.
      const current = currentFile?.();
      if (native && current) {
        const { hash, stat } = await readNativeFile(native, current.path);
        return { hash, stat };
      }
      if (!readBytes) throw new Error("Missing local file reader.");
      const { hash } = await runtime.hashAndReturnBytes(await readBytes());
      const stat = current ?? initial;
      return { hash, stat: stat ? { mtime: stat.mtime, size: stat.size } : null };
    },
  };
}
