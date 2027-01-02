export type SynchUiEvent =
  | { type: "language-changed" }
  | { type: "server-save-state-changed" }
  | { type: "sync-status-changed" }
  | { type: "storage-status-changed" }
  | { type: "blocked-file-changed" }
  | { type: "conflict-count-changed" };
