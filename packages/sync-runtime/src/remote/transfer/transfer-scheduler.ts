import type { TransferLane } from "../../wasm/bindings.js";
import { wasmRuntime } from "../../wasm/runtime";

export type TransferDirection = "upload" | "download";
export interface TransferResult<T> { value: T; bytes: number }

interface Lane {
  policy: TransferLane;
  queue: Array<{ start(): void; reject(error: Error): void }>;
  active: Set<Promise<void>>;
}

function createLane(): Lane {
  const { TransferLane } = wasmRuntime();
  return { policy: new TransferLane(), queue: [], active: new Set() };
}

/** Rust admits work independently in each direction. The host owns FIFO jobs. */
export class TransferScheduler {
  private readonly lanes: Partial<Record<TransferDirection, Lane>> = {};
  private closing?: Promise<void>;

  constructor(private readonly now: () => number = () => performance.now()) {}

  run<T>(direction: TransferDirection, work: () => Promise<TransferResult<T>>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("Transfer scheduler is closed."));
    return new Promise<T>((resolve, reject) => {
      const lane = this.lanes[direction] ??= createLane();
      const start = () => {
        const started = this.now();
        const job = Promise.resolve().then(work).then(result => {
          lane.policy.succeeded(result.bytes, this.now() - started);
          resolve(result.value);
        }, (error: unknown) => {
          lane.policy.failed(this.now(), isCongestionError(error));
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Forward the original failure, including status/code used by the caller's retry policy.
          reject(error);
        }).finally(() => {
          lane.active.delete(job);
          this.pump(lane);
        });
        lane.active.add(job);
      };
      lane.queue.push({ start, reject });
      this.pump(lane);
    });
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    const lanes = Object.values(this.lanes);
    // Join the final pump too. The caller's result can settle before that callback.
    this.closing = Promise.allSettled(lanes.flatMap(lane => [...lane.active])).then(() => {
      for (const lane of lanes) lane.policy.free();
    });
    for (const lane of lanes) {
      for (const job of lane.queue.splice(0)) job.reject(new Error("Transfer scheduler is closed."));
    }
    return this.closing;
  }

  private pump(lane: Lane): void {
    if (this.closing) return;
    const count = lane.policy.admit(this.now(), lane.active.size, lane.queue.length);
    for (const job of lane.queue.splice(0, count)) job.start();
  }
}

function isCongestionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { status?: unknown; name?: unknown; code?: unknown };
  return (typeof value.status === "number" && [408, 429, 502, 503, 504].includes(value.status))
    || value.name === "TimeoutError"
    || value.code === "ETIMEDOUT"
    || value.code === "ESOCKETTIMEDOUT";
}
