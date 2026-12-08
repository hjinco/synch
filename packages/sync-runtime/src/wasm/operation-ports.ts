import type { CachedSyncBlobRow, RemoteSyncEntryRow, SyncEntryRow } from "../store/records";

export interface RuntimeIO {
  rules(): string;
  begin(kind: "pull" | "push" | "local"): {
    report(progress: import("../diagnostics/user-visible-status").SyncOperationProgress): Promise<void>;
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

export interface ConfigIO {
  owners: import("./bindings.js").StateStore;
  rules(): string;
  /** Rust reads entry records here directly. */
  readonly tables: import("../store/ports").SyncEntryTables;
  download(row: RemoteSyncEntryRow & { blobId: string }): Promise<Content>;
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
}
