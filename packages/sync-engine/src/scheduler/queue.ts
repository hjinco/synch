import { afterPush, nextWork, type SyncWork } from "./scheduling";

export type WorkResult =
  | { kind: "pull" }
  | { kind: "push"; hasMore: boolean; shouldPullAfterPush: boolean; stopReason?: "storage_quota_exceeded" };

export type WorkAction = { kind: "pull" } | { kind: "push"; priorityEntryIds: string[] };

// Notifications arriving during I/O belong to the next batch. On failure,
// put only the unfinished work back alongside those notifications.
export class WorkQueue {
  private readonly pending = new Set<SyncWork>();
  private readonly active = new Set<SyncWork>();
  private priority: string[] = [];

  queue(work: SyncWork) {
    this.pending.add(work);
  }

  hasPending(work?: SyncWork) {
    return work ? this.pending.has(work) : this.pending.size > 0;
  }

  begin() {
    for (const work of this.pending) this.active.add(work);
    this.pending.clear();
  }

  next(): WorkAction | null {
    const work = nextWork({ pull: this.active.has("pull"), push: this.active.has("push") }, this.priority.length > 0);
    if (work === "push") return { kind: work, priorityEntryIds: [...this.priority] };
    return work === "pull" ? { kind: work } : null;
  }

  complete(result: WorkResult) {
    this.active.delete(result.kind);
    if (result.kind === "pull") return;
    if (!result.hasMore) this.priority = [];
    const next = afterPush(this.active.has("pull"), result);
    if (next.kind === "stop") return next.reason;
    if (next.queuePush) this.queue("push");
    if (next.pullNow) this.active.add("pull");
  }

  retry(priority?: readonly string[]) {
    if (priority) {
      this.priority = [...priority];
      this.queue("push");
    }
    for (const work of this.active) this.queue(work);
    this.active.clear();
  }
}
