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
