import type { SyncMetadataCryptoContext } from "../crypto/crypto";
import type { LocalFileStat } from "../entries";
import type {
  LocalSyncEntryRow, PendingMutationRow, RemoteSyncEntryRow, SyncReconcileEntryState, SyncReconcileEntryUpdate,
} from "../store/records";

export interface MutationIO {
  uuid(): string;
  now(): number;
  encrypt(path: string, hash: string | null, context: SyncMetadataCryptoContext): Promise<string>;
}

export interface PathIO extends MutationIO {
  same(first: string, second: string): Promise<boolean>;
  decrypt(pending: Pick<PendingMutationRow, "entryId" | "op" | "baseRevision" | "blobId" | "encryptedMetadata">): Promise<string>;
}

export type Change =
  | { operation: "create" | "modify" | "delete" | "pull" }
  | { operation: "rename"; oldPath: string; fromIncluded: boolean; hasFile: boolean };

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
  owners: import("./bindings.js").StateStore;
  dispose(): void;
  suppressed(path: string): boolean;
  reserve(): Promise<void>;
  read(): Promise<{ hash: string; stat: LocalFileStat | null } | null>;
  localAt(path: string): Promise<LocalSyncEntryRow | null>;
  local(id: string): Promise<LocalSyncEntryRow | null>;
  visible(path: string): Promise<string | null>;
  remote(id: string): Promise<RemoteSyncEntryRow | null>;
  identify(path: string): Promise<string>;
  dirty(id: string): Promise<PendingMutationRow | null>;
  deletes(): Promise<PendingMutationRow[]>;
  forget(id: string): Promise<void>;
  refresh(row: LocalSyncEntryRow): Promise<void>;
  apply(update: SyncReconcileEntryUpdate): Promise<void>;
}

type Listed = LocalFileStat & { path: string; handle: number };
export interface ScanIO extends PathIO {
  stale(): unknown;
  files(offset: number, count: number): Promise<Listed[]>;
  entries(offset: number, count: number): Promise<SyncReconcileEntryState[]>;
  included(path: string): boolean;
  device(path: string): boolean;
  fold(path: string): string;
  excluded(path: string): Promise<boolean>;
  excludedAlias(path: string): Promise<boolean>;
  hidden(path: string): Promise<boolean>;
  lookup(path: string): Promise<Listed | null>;
  hash(handle: number): Promise<string>;
  clearLocal(id: string): Promise<void>;
  applyBatch(updates: SyncReconcileEntryUpdate[]): Promise<void>;
}
export interface ScanOptions {
  lookup: boolean;
  aliases: boolean;
  exclusions: boolean;
  concurrency: number;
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
