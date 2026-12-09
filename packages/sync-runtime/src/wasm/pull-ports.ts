import type { ListEntryStatesRequest, ListEntryStatesResponse, PullConflictEvent, PullRollbackEvent, RemoteEntryState } from "../pull-contracts";
import type { SyncEntryTables } from "../store/ports";
import type { CachedSyncBlobRow, DeferredSyncFile, SyncEntryRow } from "../store/records";

export interface PullOnceResult {
  cursor: number;
  entriesApplied: number;
  filesWritten: number;
  filesDeleted: number;
  conflictsCreated: number;
}

export interface PullOptions {
  atomicWrites: boolean;
  selection: boolean;
  checkExclusions: boolean;
  /** Rust defaults, floors and bounds these host settings. */
  concurrency?: number;
  windowSize?: number;
}

export interface Download {
  state: RemoteEntryState & { blobId: string };
  finalPath: string;
  hash: string;
  existing: SyncEntryRow | null;
  cacheBase: boolean;
  content: "adopt" | "download";
}

type FileEvent = { operation: "upsert" | "delete"; path: string; revision: number };

export interface ApplyIO {
  /** Rust reads and writes entry records here directly. */
  readonly tables: SyncEntryTables;
  hidden(path: string): Promise<boolean>;
  remove(path: string): Promise<boolean>;
  moveFile(from: string, to: string): Promise<void>;
  /** Throws when the host must never modify `path`. */
  writable(path: string): void;
  onlyChild(path: string): Promise<boolean>;
  /** Changes the spelling of one existing path in place. */
  respell(from: string, to: string): Promise<void>;
  /** A fresh handle each call. Rust takes ownership of it. */
  content(): import("./bindings.js").PullContent;
  /** The window slot whose content Rust writes through this port. */
  readonly slot: number;
  writeCopy(path: string, bytes: Uint8Array): Promise<void>;
  writeFile(path: string, bytes: Uint8Array, transfer: Transfer): Promise<void>;
  /** Journal and vault primitives Rust uses to install files safely. */
  recovery(): import("./recovery-ports").RecoveryHost;
  suppress(paths: string[]): () => void;
  check(): void;
  started(file: FileEvent): void;
  completed(file: FileEvent): void;
  conflict(event: PullConflictEvent): void;
  failed(file: FileEvent): void;
  changed(paths: string[]): Error;
  invalidate(): void;
  cleanup(id: string): Promise<void>;
  queued(): void;
}

export interface SelectionIO {
  readonly tables: SyncEntryTables;
  readonly version: number | undefined;
  markers(): Promise<DeferredSyncFile[]>;
  /** A promise checks storage aliases that can change independently of the rules. */
  excluded(path: string): boolean | Promise<boolean>;
}

type Reservation = import("../content/content-runtime").ContentReservation;
type Transfer = import("./diagnostic-ports").TransferLog;

/** Primitives for pull content. Rust decides what to read, verify, cache and merge. */
export interface ContentHost {
  reserve(bytes: number): Promise<Reservation>;
  exists(path: string): Promise<boolean>;
  size(path: string): Promise<number>;
  read(path: string): Promise<Uint8Array>;
  hashFile(path: string, size: number, reservation: Reservation): Promise<string>;
  /** A worker may take `bytes`. Rust uses the returned buffer. */
  hash(bytes: Uint8Array): Promise<{ hash: string; bytes: Uint8Array }>;
  transfer(path: string, size: number | undefined): Transfer;
  download(blobId: string, transfer: Transfer): Promise<Uint8Array>;
  /** Throws when the device file selection changed. */
  check(): void;
  cached(blobId: string): Promise<CachedSyncBlobRow | null>;
  cache(blob: CachedSyncBlobRow): Promise<void>;
  comparable(text: Uint8Array, path: string): boolean;
  readonly atomicWrites: boolean;
  uuid(): string;
  now(): number;
  snapshotChanged(path: string): Error;
}

export interface PullIO extends SelectionIO {
  cursor(): Promise<number>;
  checkpoint(cursor: number): Promise<void>;
  lookupMarkers(ids: string[]): Promise<(DeferredSyncFile | undefined)[]>;
  saveMarkers(files: DeferredSyncFile[]): Promise<void>;
  removeMarkers(ids: string[]): Promise<void>;
  journal(): import("./recovery-ports").Journal;
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("./bindings.js").SyncCipher;
  authorize(): Promise<void>;
  list(request: ListEntryStatesRequest): Promise<ListEntryStatesResponse>;
  progress(value: { totalKnown: boolean; completedEntries: number; totalEntries: number }): Promise<void>;
  behind(): Error;
  waiting(ids: string[]): Error;
  check(): void;
  changed(): void;
  rollback(event: PullRollbackEvent): void;
  hidden(path: string): Promise<boolean>;
  allowed(path: string, deleted: boolean): boolean;
  managed(path: string): boolean;
  same(a: string, b: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  /** Milliseconds since the epoch. Rust names conflict copies in the host's local time. */
  now(): number;
  changedPaths(error: unknown): readonly string[];
  retry(error: unknown): boolean;
  stale(): Error;
  observePath(slot: number, path: string): import("./local-ports").EventIO;
  queued(): void;
  /** A fresh handle each call. Rust takes ownership of it. */
  content(): import("./bindings.js").PullContent;
  policy(): string;
  failed(error: unknown, files: FileEvent[]): void;
  application(slot: number): ApplyIO;
}
