import type { LocalReader, SyncContentRuntimeDeps } from "../content/runtime";
import type { SyncDiagnostics } from "../diagnostics/types";
import { checkStat, SnapshotMismatch, withSnapshot, type SnapshotLog, type SnapshotRead } from "./snapshot";
import type { FileSnapshot, LocalFileStat, SyncVaultFile, SyncVaultScanner } from "./vault-ports";
import { wasmPath } from "../rules/wasm-path";
import { type ReadPort, blockReader, hashVaultFile, pathAccess, snapshotHasher } from "./files";

export interface ChangedFile {
  readBytes: () => Promise<Uint8Array>;
  readonly stat?: FileSnapshot | null;
  currentStat?(): Promise<FileSnapshot | null>;
}

export type LocalChangeEvent =
  | { operation: "create" | "modify"; path: string; file: ChangedFile }
  | { operation: "delete"; path: string }
  | { operation: "rename"; oldPath: string; path: string; fromIncluded: boolean; file: ChangedFile | null }
  // A path watcher must inspect the filesystem in event order. Null skips the event.
  | { operation: "watch"; path: string; inspect(): Promise<ChangedFile | "missing" | null> };

export type LocalChangeResult = "queued" | "untracked-delete" | "ignored";

type Capture = { bytes?: Uint8Array };
type Listed = LocalFileStat & { path: string; handle: number };
interface PollSnapshot {
  files: Map<string, LocalFileStat>;
  valid: boolean;
}
type ScanIO = LocalReader & {
  pollSnapshot?: PollSnapshot;
  canSnapshot: boolean;
  deferHash(error: unknown, retrying: boolean): boolean;
  yieldIfNeeded(): Promise<void>;
  fileCount(config: boolean): number;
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
  diagnostics?: Pick<SyncDiagnostics, "record" | "recordFormatted">;
}

export type ReconcileOnceResult = ScanResult;

/** Give the renderer a task boundary during large scans. A resolved promise
 * alone still runs in the same turn. Never yield inside a database transaction. */
export function createScanYield() {
  return typeof document === "undefined" ? async () => {} : taskYield(12);
}

// Rust can poll ready siblings immediately. JS storage and crypto promises
// also need a host task boundary. Yield once per group, without a timer.
export function createBatchYield() {
  return taskYield(0);
}

function taskYield(intervalMs: number) {
  let last = performance.now();
  return async () => {
    if (typeof MessageChannel === "undefined" || performance.now() - last < intervalMs) return;
    await new Promise<void>(resolve => {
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

// Keep only metadata, never the read closures (which can retain live TFiles).
// An indexed copy of a hidden file takes precedence in the full listing.
function capturePollSnapshot(files: readonly Listed[], settings: readonly Listed[]): PollSnapshot {
  const snapshot = new Map<string, LocalFileStat>();
  for (const { path, size, mtime } of files) {
    if (path.startsWith(".") || path.includes("/.")) snapshot.set(path, { size, mtime });
  }
  for (const { path, size, mtime } of settings) snapshot.set(path, { size, mtime });
  return { files: snapshot, valid: true };
}

export function listing(deps: ScanDeps, configFiles?: () => Promise<SyncVaultFile[]>) {
  const { scanner } = deps;
  return {
    ...pathAccess(scanner),
    lookup: !!scanner.lookupFile,
    hashConcurrency: deps.hashConcurrency,
    scanEvents: deps.diagnostics,
    async pollUnchanged({ files: previous, valid }: PollSnapshot): Promise<boolean> {
      if (!valid || !scanner.listHiddenFiles) return false;
      const hidden = await scanner.listHiddenFiles();
      const settings = await configFiles?.() ?? [];
      if (hidden.length + settings.length !== previous.size) return false;
      const seen = new Set<string>();
      for (const files of [hidden, settings]) {
        for (const { path, mtime, size } of files) {
          const old = previous.get(path);
          if (!old || old.mtime !== mtime || old.size !== size || seen.has(path)) return false;
          seen.add(path);
        }
      }
      return true;
    },
    async list(polling = false): Promise<ScanIO> {
      const listed = await scanner.listFiles();
      const config = await configFiles?.() ?? [];
      const yieldIfNeeded = taskYield(8);
      // Each lookup may return a different receiver for the same spelling.
      // Keep the exact handle Rust selects until hashing completes.
      const handles: SyncVaultFile[] = [];
      const snapshots: Listed[] = [];
      const describe = (file: SyncVaultFile) => {
        const snapshot = { path: wasmPath(file.path), mtime: file.mtime, size: file.size, handle: handles.length };
        handles.push(file);
        snapshots.push(snapshot);
        return snapshot;
      };
      const vaultFiles = listed.map(describe);
      const settings = config.map(describe);
      const pollSnapshot = polling && scanner.listHiddenFiles ? capturePollSnapshot(vaultFiles, settings) : undefined;
      return {
        pollSnapshot,
        canSnapshot: !!blockReader(scanner),
        deferHash: (error, retrying) => error instanceof SnapshotMismatch && error.defer(retrying),
        yieldIfNeeded,
        fileCount: config => (config ? settings : vaultFiles).length,
        async files(config, offset, count) {
          await yieldIfNeeded();
          return (config ? settings : vaultFiles).slice(offset, offset + count);
        },
        async lookup(path) {
          const file = await scanner.lookupFile?.(path);
          // The lookup can add a missing file, change its spelling or
          // remove a file from the listing used by reconciliation.
          if (pollSnapshot && (file || pollSnapshot.files.has(path))) pollSnapshot.valid = false;
          return file ? describe(file) : null;
        },
        async hashListed(handle, limit, times, capture?: Capture) {
          const file = handles[handle], snapshot = snapshots[handle];
          const read: SnapshotRead = { stage: "scan", path: snapshot.path, diagnostics: deps.diagnostics };
          checkStat(read, "listing", snapshot, file);
          const result = await hashVaultFile(scanner, read, () => file.readBytes(), {
            hash: snapshotHasher(deps.contentRuntime, !!capture), listed: snapshot, maxBytes: limit, times,
          });
          if (capture) capture.bytes = result.bytes;
          return result.hash;
        },
      };
    },
  };
}

export function openEvent(
  { contentRuntime, vaultAdapter, diagnostics }: SyncContentRuntimeDeps & { vaultAdapter?: ReadPort; diagnostics?: SnapshotLog },
  file: ChangedFile, path = "",
) {
  const read: SnapshotRead = { stage: "event", path, diagnostics };
  let retrying = false;
  let deferred: SnapshotMismatch | undefined;
  return {
    get deferred() { return deferred; },
    initialSize: file.stat?.size ?? 0,
    async hashCurrent(reserved: number, snapshot = false, capture?: Capture) {
      // An event supplies a whole-file callback, never a bounded reader.
      if (snapshot && (!vaultAdapter || blockReader(vaultAdapter) !== "snapshot")) return null;
      const refresh = file.currentStat?.bind(file);
      const current = refresh ? await refresh() : file.stat;
      if (current === null) {
        diagnostics?.record({ type: "file_snapshot_changed", path, stage: "event", check: "missing" });
        deferred = new SnapshotMismatch(path, "missing");
        return null;
      }
      const before = current && { size: current.size, mtime: current.mtime, ctime: current.ctime };
      if (snapshot && (!refresh || !before || !Number.isSafeInteger(before.size) || before.size < 0)) return null;
      if (before && before.size > reserved) return { required: before.size };
      let initial: Uint8Array | undefined = await file.readBytes();
      if (refresh && initial.length > reserved) return { required: initial.length };
      const readBytes = () => {
        if (!initial) return file.readBytes();
        const bytes = initial;
        initial = undefined;
        return Promise.resolve(bytes);
      };
      try {
        const hash = snapshotHasher(contentRuntime, !!capture);
        const result = before && refresh
          ? await withSnapshot(read, before, refresh, readBytes, { hash, maxBytes: snapshot ? reserved : undefined })
          : await hash(initial);
        if (capture && before && refresh) capture.bytes = result.bytes;
        const stat = before && { size: before.size, mtime: before.mtime };
        return { hash: result.hash, stat };
      } catch (error) {
        if (!(error instanceof SnapshotMismatch)) throw error;
        // After the immediate retry, release the reservation before scheduling a fresh scan.
        if (error.defer(retrying)) {
          deferred = error;
          return null;
        }
        retrying = true;
        throw error;
      }
    },
  };
}
