import type { SyncConflictPolicy } from "../contracts/rules";
export type { SyncConflictPolicy } from "../contracts/rules";
export function normalizeSyncConflictPolicy(value: unknown): SyncConflictPolicy {
  return value === "prefer-remote" ? "prefer-remote" : "conflict-copy";
}
