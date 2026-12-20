export type SynchUiEvent =
  | { type: "sync-status-changed" }
  | { type: "storage-status-changed" }
  | { type: "blocked-file-changed" }
  | { type: "conflict-count-changed" };
