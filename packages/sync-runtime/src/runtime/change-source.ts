import type { LocalFileStat } from "../entries";
import type { SyncEventRecorder } from "../local/events/recorder";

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

// Return only diagnostic fields. File readers and live handles stay with the host.
export async function recordChange(
  recorder: SyncEventRecorder,
  event: LocalChangeEvent,
): Promise<LocalFileEvent | "untracked-delete" | "ignored"> {
  const { path } = event;
  if (event.operation === "watch") {
    const file = await event.inspect();
    if (!file) return "ignored";
    event = file === "missing" ? { operation: "delete", path } : { operation: "modify", path, file };
  }
  if (event.operation === "delete") {
    return await recorder.recordDelete(path) ? { operation: "delete", path } : "untracked-delete";
  }
  if (event.operation === "rename") {
    const { oldPath, file, fromIncluded } = event;
    if (!file) {
      if (!fromIncluded || !await recorder.recordDelete(oldPath)) return "ignored";
      return { operation: "rename", path: oldPath, oldPath };
    }
    const changed = fromIncluded
      ? await recorder.recordRenameFromFile(oldPath, path, file.readBytes, file.stat, file.currentFile)
      : await recorder.recordUpsertFromFile(path, file.readBytes, file.stat, file.currentFile);
    return changed ? { operation: "rename", path, oldPath } : "ignored";
  }
  const { file, operation } = event;
  const changed = await recorder.recordUpsertFromFile(path, file.readBytes, file.stat, file.currentFile);
  return changed ? { operation, path } : "ignored";
}
