export type ErrorKind = "history" | "unavailable" | "paused" | "connection" | "rules";

export type Timer = "push" | "syncRetry" | "reconnect" | "poll";

export type SyncStopScope = "auto-sync" | "all-sessions";
