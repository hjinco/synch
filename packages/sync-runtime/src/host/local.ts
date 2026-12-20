import type { LocalReader, SyncContentRuntimeDeps } from "../content/runtime";
import type { SyncDiagnostics } from "../diagnostics/types";
import { SyncStateChangedError } from "../errors";
import type { FileSnapshot, LocalFileStat, SyncVaultFile, SyncVaultScanner } from "./vault-ports";
import { wasmPath } from "../rules/wasm-path";
import { type ReadPort, blockReader, hashSnapshot, hashVaultFile, pathAccess } from "./files";

export interface ChangedFile {
  readBytes: () => Promise<Uint8Array>;
  readonly stat?: FileSnapshot;
  currentStat?(): Promise<FileSnapshot | null>;
}

export type LocalChangeEvent =
  | { operation: "create" | "modify"; path: string; file: ChangedFile }
  | { operation: "delete"; path: string }
  | {
      operation: "rename";
      oldPath: string;
      path: string;
      fromIncluded: boolean;
      file: ChangedFile | null;
    }
  // A path watcher must inspect the filesystem in event order. Null skips the event.
  | { operation: "watch"; path: string; inspect(): Promise<ChangedFile | "missing" | null> };

export type LocalChangeResult = "queued" | "untracked-delete" | "ignored";

type Listed = LocalFileStat & { path: string; handle: number };
type ScanIO = LocalReader & {
  canSnapshot: boolean;
  yieldIfNeeded(): Promise<void>;
  fileCount(config: boolean): number;
  files(config: boolean, offset: number, count: number): Promise<Listed[]>;
  lookup(path: string): Promise<Listed | null>;
};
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
  diagnostics?: Pick<SyncDiagnostics, "record" | "recordFormatted">;
}

export type ReconcileOnceResult = ScanResult;

/** Give the renderer a task boundary during large scans. A resolved promise
 * alone still runs in the same turn. Never yield inside a database transaction. */
export function createScanYield() {
  return typeof document === "undefined" ? async () => {} : taskYield(12);
}

function taskYield(intervalMs: number) {
  let last = performance.now();
  return async () => {
    if (typeof MessageChannel === "undefined" || performance.now() - last < intervalMs) return;
    await new Promise<void>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        port2.close();
        resolve();
      };
      port2.postMessage(null);
    });
    last = performance.now();
  };
}

export function listing(deps: ScanDeps, configFiles?: () => Promise<SyncVaultFile[]>) {
  const { scanner } = deps;
  return {
    ...pathAccess(scanner),
    lookup: !!scanner.lookupFile,
    hashConcurrency: deps.hashConcurrency,
    scanEvents: deps.diagnostics,
    async list(): Promise<ScanIO> {
      const listed = await scanner.listFiles();
      const config = (await configFiles?.()) ?? [];
      const yieldIfNeeded = taskYield(8);
      // Each lookup may return a different receiver for the same spelling.
      // Keep the exact handle Rust selects until hashing completes.
      const handles: SyncVaultFile[] = [];
      const snapshots: Listed[] = [];
      const describe = (file: SyncVaultFile) => {
        const snapshot = {
          path: wasmPath(file.path),
          mtime: file.mtime,
          size: file.size,
          handle: handles.length,
        };
        handles.push(file);
        snapshots.push(snapshot);
        return snapshot;
      };
      const vaultFiles = listed.map(describe);
      const settings = config.map(describe);
      return {
        canSnapshot: !!blockReader(scanner),
        yieldIfNeeded,
        fileCount: (config) => (config ? settings : vaultFiles).length,
        async files(config, offset, count) {
          await yieldIfNeeded();
          return (config ? settings : vaultFiles).slice(offset, offset + count);
        },
        async lookup(path) {
          const file = await scanner.lookupFile?.(path);
          return file ? describe(file) : null;
        },
        async hashListed(handle, limit) {
          const file = handles[handle],
            snapshot = snapshots[handle];
          if (file.size !== snapshot.size || file.mtime !== snapshot.mtime)
            throw new SyncStateChangedError();
          const result = await hashVaultFile(
            deps.contentRuntime,
            scanner,
            snapshot.path,
            () => file.readBytes(),
            snapshot,
            limit,
          );
          return result.hash;
        },
      };
    },
  };
}

export function openEvent(
  { contentRuntime, vaultAdapter }: SyncContentRuntimeDeps & { vaultAdapter?: ReadPort },
  file: ChangedFile | null,
) {
  return {
    initialSize: file?.stat?.size ?? 0,
    async hashCurrent(reserved: number, snapshot = false) {
      if (!file) throw new Error("Missing local file reader.");
      // An event supplies a whole-file callback, never a bounded reader.
      if (snapshot && (!vaultAdapter || blockReader(vaultAdapter) !== "snapshot")) return null;
      const refresh = file.currentStat?.bind(file);
      const current = refresh ? await refresh() : file.stat;
      if (current === null) throw new SyncStateChangedError();
      const before = current && { size: current.size, mtime: current.mtime, ctime: current.ctime };
      if (
        snapshot &&
        (!refresh || !before || !Number.isSafeInteger(before.size) || before.size < 0)
      )
        return null;
      if (before && before.size > reserved) return { required: before.size };
      const bytes = await file.readBytes();
      if (refresh && bytes.length > reserved) return { required: bytes.length };
      if (snapshot && bytes.buffer.byteLength > reserved) return null;
      const result =
        before && refresh
          ? await hashSnapshot(
              contentRuntime,
              bytes,
              before,
              refresh,
              () => new SyncStateChangedError(),
            )
          : await contentRuntime.hashAndReturnBytes(bytes);
      const stat = before && { size: before.size, mtime: before.mtime };
      return { hash: result.hash, stat };
    },
  };
}
