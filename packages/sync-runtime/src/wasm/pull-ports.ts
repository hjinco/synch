import type { SyncedEntryMetadata } from "../entries";
import type { ListEntryStatesRequest, ListEntryStatesResponse, PullConflictEvent, PullRollbackEvent, RemoteEntryState } from "../pull-contracts";
import type {
  BaseSyncEntryRow, DeferredSyncFile, LocalSyncEntryRow, PendingMutationRow, RemoteSyncEntryRow,
  SyncEntryRow, SyncEntryStateRow,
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

export type Pending = Pick<PendingMutationRow,
  "entryId" | "mutationId" | "op" | "baseRevision" | "blobId" | "encryptedMetadata">;
export type Base = Pick<BaseSyncEntryRow, "blobId" | "hash">;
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
  remote(id: string): Promise<RemoteSyncEntryRow | null>;
  local(id: string): Promise<LocalSyncEntryRow | null>;
  dirty(id: string): Promise<PendingMutationRow | null>;
  saveRemote(row: RemoteSyncEntryRow): Promise<void>;
  restoreLocal(row: LocalSyncEntryRow): Promise<void>;
  restoreDirty(row: PendingMutationRow): Promise<void>;
  releaseRemotePath(row: RemoteSyncEntryRow): Promise<void>;
  clearRemote(id: string): Promise<void>;
  clearLocal(id: string): Promise<void>;
  clearDirty(mutationId: string): Promise<void>;
  deleteEntry(id: string): Promise<void>;
  upsert(row: SyncEntryRow, localPath: string | null): Promise<void>;
  hidden(path: string): Promise<boolean>;
  hash(path: string): Promise<string | null>;
  remove(path: string): Promise<boolean>;
  moveFile(from: string, to: string): Promise<void>;
  /** Throws when the host must never modify `path`. */
  writable(path: string): void;
  onlyChild(path: string): Promise<boolean>;
  /** Changes the spelling of one existing path in place. */
  respell(from: string, to: string): Promise<void>;
  destination(id: string): { path: string; hash: string };
  conflictCopy(path: string): Promise<void>;
  /** `text` keeps the replaced text so the install can compare it before writing. */
  journal(id: string, expected: string | null, pending: string | null, localPath: string | null, text: boolean): Promise<void>;
  replace(id: string, local: boolean): Promise<void>;
  install(id: string): Promise<void>;
  preserve(id: string): Promise<{
    io: import("./recovery-ports").MergeIO & { dispose(): void };
    base: RemoteSyncEntryRow;
    path: string;
    hash: string;
  }>;
  commitMerge(id: string): Promise<void>;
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

export type MergeBytes = (base: Uint8Array, local: Uint8Array, remote: Uint8Array) => Uint8Array | undefined;

export interface PullIO extends SelectionIO {
  cursor(): Promise<number>;
  checkpoint(cursor: number): Promise<void>;
  entry(id: string): Promise<SyncEntryRow | null>;
  owner(path: string): Promise<SyncEntryRow | null>;
  remote(id: string): Promise<RemoteSyncEntryRow | null>;
  remotes(): Promise<RemoteSyncEntryRow[]>;
  local(id: string): Promise<LocalSyncEntryRow | null>;
  localAt(path: string): Promise<LocalSyncEntryRow | null>;
  stored(id: string): Promise<SyncEntryStateRow | null>;
  dirty(id: string): Promise<Pending | null>;
  mutations(): Promise<Pending[]>;
  lookupMarkers(ids: string[]): Promise<(DeferredSyncFile | undefined)[]>;
  saveMarkers(files: DeferredSyncFile[]): Promise<void>;
  removeMarkers(ids: string[]): Promise<void>;
  journal(): import("./recovery-ports").Journal;
  authorize(): Promise<void>;
  list(request: ListEntryStatesRequest): Promise<ListEntryStatesResponse>;
  decrypt(state: RemoteEntryState): Promise<SyncedEntryMetadata>;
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
  pendingMetadata(pending: Pending): Promise<SyncedEntryMetadata>;
  exists(path: string): Promise<boolean>;
  conflictPath(path: string, collision: boolean): Promise<string>;
  claim(path: string): void;
  resetClaims(): void;
  changedPaths(error: unknown): readonly string[];
  retry(error: unknown): boolean;
  stale(): Error;
  estimate(sizes: number[], paths: string[]): Promise<number>;
  reserve(slot: number, bytes: number): Promise<void>;
  release(slot: number): void;
  hash(slot: number, path: string): Promise<string | null>;
  observePath(slot: number, path: string): import("./local-ports").EventIO;
  queued(): void;
  content(slot: number, plan: Download): Promise<void>;
  merge(slot: number, id: string, pending: Pending, base: Base, merge: MergeBytes): Promise<"local" | "remote-text" | "keep-source" | null>;
  policy(): string;
  copy(slot: number, path: string, destination: string): Promise<void>;
  failed(error: unknown, files: FileEvent[]): void;
  application(slot: number): ApplyIO;
}
