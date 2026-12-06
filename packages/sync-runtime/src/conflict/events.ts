export interface PullConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  reason: "local_pending_mutation" | "remote_path_collision";
  originalPath: string;
  conflictPath: string | null;
}
