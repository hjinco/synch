import type { CachedSyncBlobRow, LocalSyncEntryRow, RemoteSyncEntryRow, SyncEntryRow } from "../store/records";

export interface RuntimeIO {
  rules(): string;
  scan(): Promise<unknown>;
  recover(): Promise<void>;
  changed(): Error;
  restore(ids?: string[]): Promise<number>;
  requestPull(): void;
}

interface Content {
  bytes: Uint8Array;
  mergeBase?: Omit<CachedSyncBlobRow, "cachedAt">;
}

export interface ConfigIO {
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
