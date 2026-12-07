import type { LocalFileStat } from "../entries";

export interface ChangedFile {
  readBytes: () => Promise<Uint8Array>;
  readonly stat?: LocalFileStat;
  currentFile?: () => LocalFileStat & { path: string };
}

export type LocalChangeEvent =
  | { operation: "create" | "modify"; path: string; file: ChangedFile }
  | { operation: "delete"; path: string }
  | { operation: "rename"; oldPath: string; path: string; fromIncluded: boolean; file: ChangedFile | null }
  // A path watcher must inspect the filesystem in event order. Null skips the event.
  | { operation: "watch"; path: string; inspect(): Promise<ChangedFile | "missing" | null> };

type LocalChangeResult = "queued" | "untracked-delete" | "ignored";
export type LocalFileEvent = { operation: "create" | "modify" | "rename" | "delete"; path: string; oldPath?: string };

export interface SyncChangeSourceContext {
  handleLocalChange(event: LocalChangeEvent, isCurrent?: () => boolean): Promise<LocalChangeResult>;
  hasActiveRemoteVaultSession: () => boolean;
  onError: (error: unknown, event?: LocalFileEvent) => void;
}

export interface SyncChangeSource {
  start(context: SyncChangeSourceContext): void;
}
