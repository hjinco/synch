import type { ListEntryStatesRequest, ListEntryStatesResponse, PullConflictEvent, PullRollbackEvent, RemoteEntryState } from "../pull-contracts";
import type { SyncEntryTables } from "../store/ports";
import type {
  CachedSyncBlobRow, DeferredSyncFile, RemoteSyncEntryRow, SyncEntryRow, TextMergeIntent,
} from "../store/records";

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
  scan: boolean;
  checkExclusions: boolean;
  concurrency: number;
  windowSize: number;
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
  /** `install.text` keeps the replaced text so the install can compare it before writing. */
  journalWrite(write: JournalWrite, install: JournalInstall, reservation: Reservation): Promise<void>;
  /** Writes `bytes` only if the file still holds `source`. A local merge records `intent` first. */
  replaceText(path: string, source: Uint8Array, bytes: Uint8Array, intent: TextMergeIntent | null, transfer: Transfer): Promise<void>;
  preserveMerge(intent: TextMergeIntent, merged: { hash: string; bytes: Uint8Array }, reservation: Reservation): Promise<{
    io: import("./recovery-ports").MergeIO & { dispose(): void };
    base: RemoteSyncEntryRow;
    path: string;
    hash: string;
  }>;
  commitMerge(intent: TextMergeIntent): Promise<void>;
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
  markers(): Promise<DeferredSyncFile[]>;
  excluded(path: string): Promise<boolean>;
  remember(clear: boolean): void;
}

type Reservation = import("../content/content-runtime").ContentReservation;
type Transfer = import("../diagnostics/file-transfer").FileTransferLog;

export interface JournalWrite {
  plan: Download;
  bytes: Uint8Array;
  transfer: Transfer;
  journalCiphertext?: Uint8Array;
}

export interface JournalInstall {
  expectedHash: string | null;
  pendingMutationId: string | null;
  text: boolean;
  /** The local text a clean merge matched. */
  mergeSource?: Uint8Array;
  localPath: string | null;
}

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
  /** Rust reads entry records here directly. */
  readonly tables: SyncEntryTables;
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
  conflictPath(path: string, collision: boolean): Promise<string>;
  claim(path: string): void;
  resetClaims(): void;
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
