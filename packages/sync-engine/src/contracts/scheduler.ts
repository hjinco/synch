export type SyncConnectionState = "connecting" | "live" | "reconnecting";
export type LoopEvent = "start" | "stop" | "connect" | "connected" | "drain" | "retry" | "reconnect" | "idle";

export type SyncWork = "pull" | "push";

export type WorkResult =
  | { kind: "pull" }
  | { kind: "push"; hasMore: boolean; shouldPullAfterPush: boolean; stopReason: "storage_quota_exceeded" | null };

export type WorkAction =
  | { kind: "pull" }
  | { kind: "push"; priorityEntryIds: string[] }
  | { kind: "stop"; reason: "storage_quota_exceeded" };

export type ScheduleEvent =
  | LoopEvent
  | "reset-retry"
  | { kind: "queue"; work: SyncWork | "both" }
  | { kind: "requeue"; priority: readonly string[] | null };

export interface ScheduleStatus {
  generation: number;
  active: boolean;
  liveAndIdle: boolean;
  pendingPull: boolean;
  pendingPush: boolean;
}

export type RetryInput = { baseMs: number; maxMs: number } & (
  | { kind: "sync" }
  | { kind: "reconnect"; attempts: number }
);
