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

type Write =
  | { kind: "conflict"; event: PullConflictEvent; mutationId: string }
  | { kind: "skip"; row: RemoteSyncEntryRow }
  | { kind: "supersede"; entryId: string; incoming: RemoteSyncEntryRow | null }
  | { kind: "remove"; path: string }
  | { kind: "adopt"; entryId: string; mutationId: string | null }
  | { kind: "release" | "upsert"; row: SyncEntryRow }
  | { kind: "move"; entryId: string; from: string; to: string; alias: boolean }
  | { kind: "verify" | "install" | "preserve" | "commitMerge"; entryId: string }
  | { kind: "journal"; entryId: string; expected: string | null; pending: string | null }
  | { kind: "replace"; entryId: string; local: boolean }
  | { kind: "clear"; mutationId: string };

type FileEvent = { operation: "upsert" | "delete"; path: string; revision: number };
export interface Application {
  locks: { entryIds: string[]; dirtyEntryIds: string[]; paths: string[] };
  disk: [string, string | null][];
  files: FileEvent[];
  suppress: string[];
  writes: Write[];
  collisions: PullConflictEvent[];
  cleanup: string[];
  queued: boolean;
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
  apply(slot: number, application: Application): Promise<{ deleted: number; copies: number }>;
}
