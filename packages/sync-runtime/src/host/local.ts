import { wasmRuntime } from "../wasm";
import type { ContentReservation, SyncContentRuntimeDeps } from "../content/content-runtime";
import { readNativeFile, type NativeFileAccess } from "../content/native-files";
import type { SyncCryptoContext } from "../crypto/crypto";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { LocalFileStat } from "../entries";
import { SyncStateChangedError } from "../errors";
import { wasmPath } from "../rules/wasm-path";
import { entryStore } from "../state/coordination";
import type { SyncEntryTables } from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import { foldVaultPath } from "../vault/path-aliases";
import type { DeviceFileExclusion, SyncVaultFile, SyncVaultPathAliases, SyncVaultScanner } from "../vault/ports";
import { pathAccess } from "./files";
import { operationKeys } from "./keys";

export interface MutationIO {
  uuid(): string;
  now(): number;
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("../bindings.js").SyncCipher;
}

export interface PathIO extends MutationIO {
  same(first: string, second: string): Promise<boolean>;
}

export type Observed = "ignored" | "untracked-delete" |
  { operation: "create" | "modify" | "rename" | "delete"; path: string; oldPath?: string };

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

export interface EventSource {
  path(value: string): string;
  open(file: ChangedFile | null): EventIO;
  localOnly: boolean;
  queued(event: Exclude<Observed, string>): void;
}

export interface EventIO extends PathIO {
  owners: import("../bindings.js").StateStore;
  dispose(): void;
  suppressed(path: string): boolean;
  reserve(): Promise<void>;
  read(): Promise<{ hash: string; stat: LocalFileStat | null } | null>;
  /** Rust reads and writes entry records here directly. */
  readonly tables: import("../store/ports").SyncEntryTables;
}

type Listed = LocalFileStat & { path: string; handle: number };
export interface ScanIO extends PathIO {
  stale(): unknown;
  files(offset: number, count: number): Promise<Listed[]>;
  included(path: string): boolean;
  device(path: string): boolean;
  fold(path: string): string;
  /** Undefined asks Rust to resolve the alias through lookup. */
  excludedAlias(path: string): boolean | Promise<boolean> | undefined;
  hidden(path: string): Promise<boolean>;
  lookup(path: string): Promise<Listed | null>;
  hash(handle: number): Promise<string>;
  /** Rust reads and writes entry records here directly. */
  readonly tables: import("../store/ports").SyncEntryTables;
}
export interface ScanOptions {
  lookup: boolean;
  aliases: boolean;
  exclusions: boolean;
  /** Hash workers. Rust defaults, floors and bounds this host setting. */
  concurrency?: number;
}
export interface ScanResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}
export interface ScanWork {
  options: ScanOptions;
  open(): Promise<ScanIO>;
  stale(error: unknown): boolean;
  deleted(paths: string[]): void;
  dispose(): void;
}

/** Rust reads the entry records directly. */
type Store = SyncEntryTables;

export interface ScanDeps extends SyncContentRuntimeDeps {
  hashConcurrency?: number;
  scanner: SyncVaultScanner;
  shouldSyncPath(path: string): boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: DeviceFileExclusion;
  getSyncStore: () => Store | null;
  getRemoteVaultKey: () => Uint8Array;
  diagnostics?: Pick<SyncDiagnostics, "record">;
}

export type ReconcileOnceResult = ScanResult;

export function bindScan(deps: ScanDeps) {
  return function prepareScan(): ScanWork {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const key = deps.getRemoteVaultKey();
    const { scanner } = deps;
    const io = localIO(() => key, scanner);
    return {
      options: {
        lookup: !!scanner.lookupFile, aliases: !!scanner.areSameFilePaths, exclusions: !!scanner.isExcludedPath,
        concurrency: deps.hashConcurrency,
      },
      stale: error => error instanceof SyncStateChangedError,
      deleted(paths) {
        for (const path of paths) {
          deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
        }
      },
      dispose: () => io.dispose(),
      async open() {
        const files = new Map((await scanner.listFiles()).map(file => [file.path, file]));
        const device = (path: string) => !!deps.isDeviceFileExcluded?.(path);
        // Each lookup can return a new file object even when its spelling is unchanged.
        // Keep the exact receiver selected by the scan until hashing completes.
        const handles: SyncVaultFile[] = [];
        const describe = (file: SyncVaultFile) => ({
          path: wasmPath(file.path), mtime: file.mtime, size: file.size, handle: handles.push(file) - 1,
        });
        const listing = Array.from(files.values(), describe);
        const lookupAlias = !!deps.isDeviceFileExcluded && !!scanner.lookupFile;
        return {
          stale: () => new SyncStateChangedError(),
          ...io, device, fold: foldVaultPath,
          files: async (offset, count) => listing.slice(offset, offset + count),
          included: path => deps.shouldSyncPath(path),
          // Without a dedicated resolver Rust can check the spelling returned by lookup.
          excludedAlias: path => deps.isExcludedAlias?.(path) ?? (lookupAlias ? undefined : false),
          hidden: pathAccess(scanner).hidden,
          async lookup(path) {
            const file = await scanner.lookupFile?.(path);
            return file ? describe(file) : null;
          },
          hash(handle) {
            const file = handles[handle];
            return deps.contentRuntime.hashFile(file.path, file.size, () => file.readBytes());
          },
          tables: store,
        };
      },
    };
  };
}

export interface EventDeps extends SyncContentRuntimeDeps, SyncVaultPathAliases {
  getRemoteVaultKey: () => Uint8Array;
  eventGate?: Pick<SyncEventGateLike, "isSuppressed">;
}

/** Rust reads and writes entries through the tables. Path owners still use the row API. */
/** Rust reads and writes entry records directly. */
export type LocalEventStore = SyncEntryTables;

export function eventIO(
  deps: EventDeps, store: LocalEventStore, file: ChangedFile | null,
  readHash?: () => Promise<string | null>,
): EventIO {
  const runtime = deps.contentRuntime;
  const io = localIO(() => deps.getRemoteVaultKey(), deps);
  const held: { reservation?: ContentReservation; native?: NativeFileAccess } = {};
  const initial = file?.stat;
  const currentFile = file?.currentFile;
  const readBytes = file?.readBytes;
  return {
    ...io,
    ...entryStore(store),
    dispose() {
      held.reservation?.release();
      io.dispose();
    },
    suppressed: path => !!deps.eventGate?.isSuppressed(path),
    async reserve() {
      const size = initial?.size ?? 0;
      if (currentFile) held.native = await runtime.nativeReader(size);
      held.reservation = await runtime.reserve(held.native ? wasmRuntime().fileChunkBytes() : size);
    },
    async read() {
      if (readHash) {
        const hash = await readHash();
        return hash === null ? null : { hash, stat: null };
      }
      // Keep the event paths for identity. A queued rename can move the live file.
      const current = currentFile?.();
      if (held.native && current) {
        const { hash, stat } = await readNativeFile(held.native, current.path);
        return { hash, stat };
      }
      if (!readBytes) throw new Error("Missing local file reader.");
      const { hash } = await runtime.hashAndReturnBytes(await readBytes());
      const stat = current ?? initial;
      return { hash, stat: stat ? { mtime: stat.mtime, size: stat.size } : null };
    },
  };
}

export function mutationIO(context: () => Pick<SyncCryptoContext, "share">): MutationIO {
  return {
    uuid: () => crypto.randomUUID(),
    now: () => Date.now(),
    cipher: () => context().share(),
  };
}

function localIO(getKey: () => Uint8Array, vault: SyncVaultPathAliases) {
  const { context, dispose } = operationKeys(getKey);
  return {
    ...mutationIO(context),
    same: pathAccess(vault).same,
    dispose,
  };
}
