import type { SyncConflictPolicy } from "./types";
export function normalizeSyncConflictPolicy(value: unknown): SyncConflictPolicy {
  return value === "prefer-remote" ? "prefer-remote" : "conflict-copy";
}
