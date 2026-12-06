import type { LoopEvent, ScheduleStatus, SyncWork, WorkAction, WorkResult } from "./types";
import type { Schedule as WasmSchedule } from "../wasm/bindings.js";
import { wasmRuntime } from "../wasm/runtime";
import { choice, flag, list, record, unsigned } from "../wasm/values";

function workAction(json: string): WorkAction | null {
  const value: unknown = JSON.parse(json);
  if (value === null) return null;
  const action = record(value);
  switch (action.kind) {
    case "pull": return { kind: "pull" };
    case "push": return {
      kind: "push",
      priorityEntryIds: list(action.priorityEntryIds).map(id => {
        if (typeof id !== "string") throw new Error("Invalid priority entry ID");
        return id;
      }),
    };
    case "stop": return { kind: "stop", reason: choice(action.reason, "storage_quota_exceeded") };
    default: throw new Error("Unknown scheduled work");
  }
}

export class Schedule {
  // Undefined before first use, null after shutdown. Late callbacks must never reopen the handle.
  private handle: WasmSchedule | null | undefined;

  private open(): WasmSchedule {
    if (this.handle === null) throw new Error("Sync runtime is disposed.");
    if (!this.handle) {
      const { Schedule: NativeSchedule } = wasmRuntime();
      this.handle = new NativeSchedule();
    }
    return this.handle;
  }

  dispose() {
    this.handle?.free();
    this.handle = null;
  }

  active() { return this.handle?.active() ?? false; }

  status(): ScheduleStatus {
    if (!this.handle) {
      return { generation: 0, active: false, liveAndIdle: false, pendingPull: false, pendingPush: false };
    }
    const status = record(JSON.parse(this.handle.status()));
    return {
      generation: unsigned(status.generation),
      active: flag(status.active),
      liveAndIdle: flag(status.liveAndIdle),
      pendingPull: flag(status.pendingPull),
      pendingPush: flag(status.pendingPush),
    };
  }

  queue(work: SyncWork | "both") { this.open().queue(work); }

  requeue(priority?: readonly string[]) {
    this.open().requeue(priority && [...priority]);
  }

  dispatch(event: LoopEvent) {
    const handle = event === "start" ? this.open() : this.handle;
    const notification = handle?.dispatch(event);
    return notification === undefined ? null : choice(notification, "connecting", "live", "reconnecting");
  }

  localChange(deferred: boolean) {
    return choice(this.handle?.localChange(deferred) ?? "ignore", "ignore", "queue", "debounce");
  }

  isCurrent(generation: number) { return this.handle?.isCurrent(BigInt(generation)) ?? false; }
  shouldYieldPush(generation: number) { return this.handle?.shouldYieldPush(BigInt(generation)) ?? true; }

  beginBatch(generation: number) {
    return this.handle ? workAction(this.handle.beginBatch(BigInt(generation))) : null;
  }

  advanceBatch(generation: number, completed: WorkResult) {
    return this.handle ? workAction(this.handle.advanceBatch(BigInt(generation), JSON.stringify(completed))) : null;
  }

  nextRetry(baseMs: number, maxMs: number) {
    const retry = record(JSON.parse(this.open().nextRetry(baseMs, maxMs)));
    if (typeof retry.delayMs !== "number") throw new Error("Invalid sync retry delay");
    return { attempt: unsigned(retry.attempt), delayMs: retry.delayMs };
  }

  resetRetry() { this.handle?.resetRetry(); }
  nextReconnect(baseMs: number, maxMs: number) { return this.open().nextReconnect(baseMs, maxMs); }
  resetReconnect() { this.handle?.resetReconnect(); }
}
