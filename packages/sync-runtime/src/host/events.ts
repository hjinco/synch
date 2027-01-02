export interface PushConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  originalPath: string;
  conflictPath: string | null;
}

export interface PullRollbackEvent {
  entryId: string;
  path: string | null;
  localRevision: number;
  remoteRevision: number;
}

export interface PullConflictEvent extends PushConflictEvent {
  reason: "local_pending_mutation" | "remote_path_collision";
}

export type ConflictNotice = Omit<PushConflictEvent, "entryId"> & {
  reason?: PullConflictEvent["reason"];
};

export type FileSyncEvent = {
  direction: "upload" | "download";
  operation: "upsert" | "delete";
  path: string;
} & (
  | { type: "file_sync_started" }
  | { type: "file_sync_completed"; revision: number }
  | { type: "file_sync_failed"; reason: string }
);

export type SyncFailurePhase =
  | "store_initialization"
  | "auto_sync_initialization"
  | "auto_sync_resume"
  | "auto_sync"
  | "reconcile"
  | "sync_event_handling"
  | "file_rule_update"
  | "local_state_reset"
  | "hidden_folder_scan";
