import type { CachedSyncBlobRow, SyncEntryRow } from "../store/records";

export interface RuntimeIO {
  rules(): string;
  begin(kind: "pull" | "push" | "local"): {
    report(progress: import("./diagnostic-ports").SyncOperationProgress): Promise<void>;
    finish(): Promise<void>;
  };
  scanning(active: boolean): void;
  prepareScan(): import("./local-ports").ScanWork;
  journal(): import("./recovery-ports").Journal | undefined;
  changed(): Error;
  config(): ConfigIO;
  requestPull(): void;
}

interface Content {
  bytes: Uint8Array;
  mergeBase?: Omit<CachedSyncBlobRow, "cachedAt">;
}

/** Remote blobs by ID. Rust decrypts and verifies them. */
export interface BlobFetch {
  download(blobId: string): Promise<Uint8Array>;
  /** A worker may take `bytes`. Rust uses the returned buffer. */
  hash(bytes: Uint8Array): Promise<{ hash: string; bytes: Uint8Array }>;
}

export interface ConfigIO {
  owners: import("./bindings.js").StateStore;
  rules(): string;
  /** Rust reads entry records here directly. */
  readonly tables: import("../store/ports").SyncEntryTables;
  readonly blobs: BlobFetch;
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("./bindings.js").SyncCipher;
  install(row: SyncEntryRow & { path: string }, content: Content | null, onlyIfAbsent: boolean): Promise<boolean>;
}

export type OpenPull = () => [import("./pull-ports").PullIO, import("./pull-ports").PullOptions];
export type OpenPush = () => Promise<[number, import("./push-ports").PushIO]>;

export interface PushWork {
  /** The server's maximum stored file size. Rust rejects values a JavaScript number cannot hold exactly. */
  limit: number;
  concurrency?: number;
  open: OpenPush;
  finish(blocked?: boolean): Promise<void>;
  /** Push progress. Rust seals it after a successful push. */
  report(progress: { totalKnown: boolean; completedEntries: number; totalEntries: number }): Promise<void>;
}
