import type { LocalChangeEvent, LocalChangeResult } from "../host/local";

export type { ChangedFile, LocalChangeEvent } from "../host/local";

export type LocalFileEvent = { operation: "create" | "modify" | "rename" | "delete"; path: string; oldPath?: string };

export interface SyncChangeSourceContext {
  handleLocalChange(event: LocalChangeEvent, isCurrent?: () => boolean): Promise<LocalChangeResult>;
  hasActiveRemoteVaultSession: () => boolean;
  onError: (error: unknown, event?: LocalFileEvent) => void;
}

export interface SyncChangeSource {
  start(context: SyncChangeSourceContext): void;
}
