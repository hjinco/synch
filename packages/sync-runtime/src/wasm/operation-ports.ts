import type { CachedSyncBlobRow, LocalSyncEntryRow, RemoteSyncEntryRow, SyncEntryRow } from "../store/records";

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
  list(): Promise<[string, string | null][]>;
  remote(id: string): Promise<RemoteSyncEntryRow | null>;
  dirty(id: string): Promise<boolean>;
  local(id: string): Promise<LocalSyncEntryRow | null>;
  current(id: string): Promise<SyncEntryRow | null>;
  download(row: RemoteSyncEntryRow & { blobId: string }): Promise<Content>;
  install(row: SyncEntryRow & { path: string }, content: Content | null, onlyIfAbsent: boolean): Promise<boolean>;
}

export type OpenPull = () => [import("./pull-ports").PullIO, import("./pull-ports").PullOptions];
export type OpenPush = () => Promise<[number, import("./push-ports").PushIO]>;

export interface PushWork {
  limit: bigint;
  concurrency?: number;
  open: OpenPush;
  finish(blocked?: boolean): Promise<void>;
}
