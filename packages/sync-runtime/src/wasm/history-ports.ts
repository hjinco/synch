import type { RestorableEntry } from "../history-contracts";
import type { ConnectionIO } from "./scheduler-ports";

export interface HistoryIO {
  connection: ConnectionIO;
  store(): {
    entry(path: string): Promise<(RestorableEntry & { deleted: boolean }) | null>;
    dirty(id: string): Promise<boolean>;
  };
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("./bindings.js").SyncCipher;
  download(blobId: string, hash: string | null): Promise<Uint8Array>;
  text(bytes: Uint8Array): string | null;
}
