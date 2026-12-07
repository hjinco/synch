import type { ContentReservation } from "../content/content-runtime";
import type { PullConflictEvent } from "../pull-contracts";
import type { SyncEntryTables } from "../store/ports";
import type { CachedSyncBlobRow, PullWriteIntent } from "../store/records";

/** A journal without its download ciphertext, which stays binary. */
export interface StoredJournal {
  intent: PullWriteIntent;
  source?: Uint8Array;
  target?: Uint8Array;
}

/** Primitives for write journals. Rust decides and carries out each recovery step. */
export interface RecoveryHost {
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("./bindings.js").SyncCipher;
  readonly tables: SyncEntryTables;
  reserveExclusive(): Promise<ContentReservation>;
  kind(path: string): Promise<"file" | "folder" | null>;
  /** Hosts that cannot tell folders from files report true. */
  folder(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  size(path: string): Promise<number>;
  read(path: string): Promise<Uint8Array>;
  hashFile(path: string, size: number, reservation: ContentReservation): Promise<string>;
  /** A worker may take `bytes`. Rust uses the returned buffer. */
  hash(bytes: Uint8Array): Promise<{ hash: string; bytes: Uint8Array }>;
  /** Hashes and encrypts a large file while streaming it. Null when the host cannot. */
  sealFile(path: string, size: number, blobId: string, reservation: ContentReservation):
    Promise<{ hash: string; encryptedBytes: Uint8Array } | null>;
  writeIfAbsent(path: string, bytes: Uint8Array, operationId: string): Promise<boolean>;
  readonly createsAtomically: boolean;
  replaceIfUnchanged(path: string, expected: Uint8Array, bytes: Uint8Array): Promise<boolean>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  discardStaged(operationId: string): Promise<void>;
  restoreFiles(): Promise<void>;
  excluded(path: string): Promise<boolean>;
  comparable(text: Uint8Array, path: string): boolean;
  journalIds(): Promise<string[]>;
  journal(id: string): Promise<StoredJournal | null>;
  putJournal(intent: PullWriteIntent, source: Uint8Array | undefined, target: Uint8Array | undefined): Promise<void>;
  removeJournal(id: string): Promise<void>;
  cached(blobId: string): Promise<CachedSyncBlobRow | null>;
  cache(blob: CachedSyncBlobRow): Promise<void>;
  conflict(event: PullConflictEvent): void;
  queued(): void;
  uuid(): string;
  now(): number;
  changed(paths: string[]): Error;
  isChanged(error: unknown): boolean;
}

export interface Journal {
  owners: import("./bindings.js").StateStore;
  pending?: Promise<void>;
  open(): RecoveryHost;
}
