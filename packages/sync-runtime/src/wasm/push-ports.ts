import type { LocalFileStat } from "../entries";
import type { DeferredSyncFile, PendingMutationRow } from "../store/records";
import type { MutationIO } from "./local-ports";

type CommitPayload = Pick<PendingMutationRow, "mutationId" | "entryId" | "op" | "baseRevision" | "blobId" | "encryptedMetadata">;
type Operation = PendingMutationRow["op"];
type Reservation = import("../content/content-runtime").ContentReservation;
type Transfer = import("./diagnostic-ports").TransferLog;

/** Primitives for one upload. Rust decides how to read, verify, encrypt and upload. */
export interface UploadHost {
  reserve(bytes: number): Promise<Reservation>;
  /** The chunk size when the host streams a file of `size` bytes, or null. */
  chunked(size: number): Promise<number | null>;
  read(path: string): Promise<Uint8Array>;
  /** A worker may take `bytes`. Rust uses the returned buffer. */
  hash(bytes: Uint8Array): Promise<{ hash: string; bytes: Uint8Array }>;
  hashStream(path: string, size: number): Promise<string>;
  /** Hashes and encrypts a streamed file in one pass. */
  sealStream(path: string, size: number, blobId: string): Promise<{ hash: string; encryptedBytes: Uint8Array }>;
  transfer(path: string, size: number | undefined): Transfer;
  upload(blobId: string, path: string, bytes: Uint8Array, transfer: Transfer): Promise<"ready" | "quota" | "tooLarge">;
  /** Ciphertext a failed commit left behind for this blob and metadata. */
  retained(blobId: string, encryptedMetadata: string): Uint8Array | null;
  retainBlob(blobId: string, encryptedMetadata: string, bytes: Uint8Array): void;
}

/** Vault, session and diagnostic primitives for push. Rust holds every file and upload. */
export interface PushIO {
  readonly writer: MutationIO;
  /** Rust reads and writes entry records here directly. */
  readonly tables: import("../store/ports").SyncEntryTables;
  readonly vaultId: string;
  readonly owners: import("./bindings.js").StateStore;
  readonly uploads: UploadHost;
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
  started(op: Operation, path: string): void;
  failed(op: Operation, path: string, reason: string): void;
  completed(op: Operation, path: string, revision: number): void;
  /** Null when the host cannot stat files. */
  stat(path: string): Promise<LocalFileStat | null>;
  /** Null when the host cannot read a size without the bytes. */
  fileSize(path: string): Promise<number | null>;
  /** The stored spelling of a file at `path`, or null when none exists. */
  present(path: string): Promise<string | null>;
  /** Whether `same` can tell two spellings name one file. */
  readonly aliases: boolean;
  /** The case and Unicode folding under which two spellings may name one file. */
  fold(path: string): string;
  /** Throws when the device file selection no longer allows `path`. */
  allowed(path: string): void;
  /** The raw result rows. Rust validates them. */
  send(payload: CommitPayload[]): Promise<unknown[]>;
  forget(id: string): void;
  rejection(code: string, message: string): Error;
  exists(path: string): Promise<boolean>;
  /** Writes the bytes of `from` to the new conflict copy `to`. */
  writeCopy(from: string, to: string): Promise<void>;
  /** Milliseconds since the epoch. Rust names conflict copies in the host's local time. */
  now(): number;
  conflict(id: string, op: Operation, path: string, copy: string | null): void;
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
