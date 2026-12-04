export type SyncWork = "pull" | "push";

/** A stale entry may need its local path owner to commit before pull can proceed. */
export function nextWork(remaining: ReadonlySet<SyncWork>, hasPriorityPush: boolean): SyncWork | null {
  if (remaining.has("push") && hasPriorityPush) return "push";
  if (remaining.has("pull")) return "pull";
  return remaining.has("push") ? "push" : null;
}

export function scheduleLocalChange(active: boolean, deferred: boolean) {
  if (!active) return "ignore";
  return deferred ? "queue" : "debounce";
}

export function afterPush(
  pendingPull: boolean,
  result: { hasMore: boolean; shouldPullAfterPush: boolean; stopReason?: "storage_quota_exceeded" },
) {
  if (result.stopReason === "storage_quota_exceeded") return { kind: "stop", reason: result.stopReason } as const;
  return {
    kind: "continue",
    queuePush: result.hasMore,
    pullNow: pendingPull || result.shouldPullAfterPush,
  } as const;
}
