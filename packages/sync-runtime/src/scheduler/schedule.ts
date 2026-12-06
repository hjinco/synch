import type { LoopEvent, ScheduleStatus, SyncWork, WorkAction, WorkResult } from "./types";
import { WorkQueue } from "./queue";
import { retryDelay } from "./retry";
import { scheduleLocalChange } from "./scheduling";
import { transition, type LoopState } from "./transitions";

export class Schedule {
  private state: LoopState = { connection: "stopped", execution: "idle", generation: 0 };
  private work = new WorkQueue();
  private retries = 0;

  status(): ScheduleStatus {
    return {
      generation: this.state.generation,
      active: this.state.connection !== "stopped",
      liveAndIdle: this.state.connection === "live" && this.state.execution === "idle",
      pendingPull: this.work.hasPending("pull"),
      pendingPush: this.work.hasPending("push"),
    };
  }

  queue(work: SyncWork | "both") {
    if (work === "both") {
      this.work.queue("pull");
      this.work.queue("push");
    } else {
      this.work.queue(work);
    }
  }

  requeue(priority?: readonly string[]) {
    this.work.retry(priority);
  }

  dispatch(event: LoopEvent) {
    const { state, notify } = transition(this.state, event);
    this.state = state;
    if (event === "stop") {
      this.work = new WorkQueue();
      this.retries = 0;
    }
    return notify ?? null;
  }

  localChange(deferred: boolean) {
    const action = scheduleLocalChange(this.state.connection !== "stopped", deferred);
    if (action === "queue") this.work.queue("push");
    return action;
  }

  isCurrent(generation: number) {
    return this.state.connection !== "stopped" && generation === this.state.generation;
  }

  beginBatch(generation: number) {
    if (!this.isCurrent(generation) || !this.work.hasPending()) return null;
    this.dispatch("drain");
    this.work.begin();
    return this.work.next();
  }

  advanceBatch(generation: number, completed: WorkResult): WorkAction | null {
    if (!this.isCurrent(generation)) return null;
    const reason = this.work.complete(completed);
    return reason ? { kind: "stop", reason } : this.work.next();
  }

  nextRetry(baseMs: number, maxMs: number) {
    const delayMs = retryDelay(this.retries, baseMs, maxMs);
    return { attempt: ++this.retries, delayMs };
  }

  resetRetry() {
    this.retries = 0;
  }
}
