import type { LocalFileStat, SyncedEntryMetadata } from "../entries";
import type { CachedSyncBlobRow, DeferredSyncFile, PendingMutationRow } from "../store/records";
import type { MutationIO } from "./local-ports";

type CommitPayload = Pick<PendingMutationRow, "mutationId" | "entryId" | "op" | "baseRevision" | "blobId" | "encryptedMetadata">;
type TooLarge = { kind: "tooLarge"; storedBytes: number };
interface Upload {
  cached(): boolean;
  verify(encrypt: boolean): Promise<{ kind: "ready" } | TooLarge |
    { kind: "changed"; hash: string; sizes: { storedBytes: number; plaintextBytes: number } }>;
  upload(): Promise<{ kind: "ready" | "quota" } | TooLarge>;
  finish(retain: boolean): void;
}

// F stays in JS. Each invocation supplies the same handle back to the adapter.
export interface PushIO<F extends { mutation: PendingMutationRow } = { mutation: PendingMutationRow }> {
  readonly writer: MutationIO;
  /** Rust reads and writes entry records here directly. */
  readonly tables: import("../store/ports").SyncEntryTables;
  readonly vaultId: string;
  readonly owners: import("./bindings.js").StateStore;
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("./bindings.js").SyncCipher;
  memoryWaiting(): boolean;
  lookupMarkers(ids: string[]): Promise<(DeferredSyncFile | undefined)[]>;
  timer(ms: number): Promise<void>;
  cancel(): void;
  checkpoint(cursor: number): Promise<void>;
  stalled(): Error;
  readonly checkHidden: boolean;
  device(path: string): boolean;
  excluded(path: string): Promise<boolean>;
  hidden(path: string): Promise<boolean>;
  same(a: string, b: string): Promise<boolean>;
  /** Rust authenticated the metadata of `file.mutation`. */
  open(file: F, metadata: SyncedEntryMetadata): void;
  size(file: F): Promise<[LocalFileStat, number] | null>;
  reserve(file: F): Promise<Upload>;
  failed(file: F, reason: string): void;
  release(file: F): void;
  startCommit(files: F[]): Promise<void>;
  /** The stored spelling of a file at `path`, or null when none exists. */
  present(path: string): Promise<string | null>;
  /** Whether `same` can tell two spellings name one file. */
  readonly aliases: boolean;
  /** The case and Unicode folding under which two spellings may name one file. */
  fold(path: string): string;
  authorize(files: F[]): CommitPayload[];
  /** The raw result rows. Rust validates them. */
  send(payload: CommitPayload[]): Promise<unknown[]>;
  forget(id: string): void;
  endTransfer(file: F, accepted: boolean): void;
  complete(file: F, revision: number | null): void;
  mergeBase(file: F, at: number): CachedSyncBlobRow | null;
  rejection(code: string, message: string): Error;
  exists(path: string): Promise<boolean>;
  /** Writes the bytes of `from` to the new conflict copy `to`. */
  writeCopy(from: string, to: string): Promise<void>;
  /** Milliseconds since the epoch. Rust names conflict copies in the host's local time. */
  now(): number;
  conflict(id: string, op: PendingMutationRow["op"], path: string, copy: string | null): void;
  progress(): Promise<void>;
}

export type StalePushMutation = Pick<PendingMutationRow, "entryId" | "baseRevision">;

export interface PushPendingMutationsResult {
  cursor: number;
  mutationsPushed: number;
  mutationsRequeued: number;
  filesCreatedOrUpdated: number;
  filesDeleted: number;
  conflictsCreated: number;
  shouldPullAfterPush: boolean;
  hasMore: boolean;
  staleMutations?: StalePushMutation[];
  stopReason?: "storage_quota_exceeded";
}
