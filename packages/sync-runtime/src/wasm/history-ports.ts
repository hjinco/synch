import type { ConnectionIO } from "./scheduler-ports";

export interface HistoryIO {
  connection: ConnectionIO;
  /** Rust reads entry records here directly. */
  store(): import("../store/ports").SyncEntryTables;
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("./bindings.js").SyncCipher;
  readonly blobs: import("./operation-ports").BlobFetch;
  text(bytes: Uint8Array): string | null;
}
