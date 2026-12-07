import { describe, expect, it, onTestFinished } from "vitest";
import { TransferScheduler, type TransferDirection, type TransferResult } from "./transfer-scheduler";

function harness() {
  let now = 0;
  const scheduler = new TransferScheduler(() => now);
  onTestFinished(() => scheduler.dispose());
  const started: number[] = [];
  const controls = new Map<number, {
    resolve: (result: TransferResult<number>) => void;
    reject: (error: unknown) => void;
  }>();
  function add(id: number, direction: TransferDirection = "upload") {
    return scheduler.run(direction, () => {
      started.push(id);
      return new Promise<TransferResult<number>>((resolve, reject) => {
        controls.set(id, { resolve, reject });
      });
    });
  }
  return { scheduler, started, controls, add, advance: (ms: number) => { now += ms; } };
}

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

describe("TransferScheduler", () => {
  it("bounds each direction independently and preserves FIFO admission", async () => {
    const h = harness();
    const jobs = Array.from({ length: 9 }, (_, i) => h.add(i));
    jobs.push(h.add(9, "download"));
    await flush();
    expect(h.started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 9]);
    h.controls.get(2)!.resolve({ value: 2, bytes: 100 });
    await flush();
    expect(h.started[h.started.length - 1]).toBe(8);
    for (const id of h.started.filter(id => id !== 2)) h.controls.get(id)!.resolve({ value: id, bytes: 100 });
    await expect(Promise.all(jobs)).resolves.toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it.each([{ status: 503 }, { name: "TimeoutError" }, { code: "ETIMEDOUT" }, { code: "ESOCKETTIMEDOUT" }])(
    "reduces admission after %s without cancelling active requests or retrying", async error => {
      const h = harness();
      const results = Promise.allSettled(Array.from({ length: 9 }, (_, i) => h.add(i)));
      await flush();
      h.controls.get(0)!.reject(error);
      await flush();
      for (const id of [1, 2, 3]) h.controls.get(id)!.resolve({ value: id, bytes: 100 });
      await flush();
      expect(h.started).toHaveLength(8); // Four still active at the reduced limit.
      h.controls.get(4)!.resolve({ value: 4, bytes: 100 });
      await flush();
      expect(h.started).toHaveLength(9);
      for (const id of [5, 6, 7, 8]) h.controls.get(id)!.resolve({ value: id, bytes: 100 });
      expect((await results)[0]).toEqual({ status: "rejected", reason: error });
    },
  );

  it.each([{ status: 401 }, { status: 403 }, { status: 413 }, new SyntaxError("invalid JSON")])(
    "does not treat application failures as congestion: %s", async error => {
      const h = harness();
      const results = Promise.allSettled(Array.from({ length: 9 }, (_, i) => h.add(i + 1)));
      await flush();
      h.controls.get(1)!.reject(error);
      await flush();
      expect(h.started).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      for (const id of [2, 3, 4, 5, 6, 7, 8, 9]) h.controls.get(id)!.resolve({ value: id, bytes: 100 });
      await results;
    },
  );

  it("probes under sustained demand using wall-clock aggregate throughput", async () => {
    const h = harness();
    const results = Promise.allSettled(Array.from({ length: 24 }, (_, id) => h.add(id)));
    await flush();
    for (let id = 0; id < 4; id += 1) {
      h.advance(500);
      h.controls.get(id)!.resolve({ value: id, bytes: 100 });
      await flush();
    }
    expect(h.started).toHaveLength(13); // Four finished, nine now active.
    const closing = h.scheduler.dispose();
    for (const id of [4, 5, 6, 7, 8, 9, 10, 11, 12]) h.controls.get(id)!.resolve({ value: id, bytes: 100 });
    await closing;
    await results;
  });

  it("rejects queued work on disposal and waits for active transfers", async () => {
    const h = harness();
    const results = Promise.allSettled(Array.from({ length: 9 }, (_, i) => h.add(i + 1)));
    await flush();
    let disposed = false;
    const closing = h.scheduler.dispose();
    expect(h.scheduler.dispose()).toBe(closing);
    void closing.then(() => { disposed = true; });
    await flush();
    expect(disposed).toBe(false);
    expect(h.started).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(h.add(4)).rejects.toThrow("closed");
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8]) h.controls.get(id)!.resolve({ value: id, bytes: 100 });
    await closing;
    expect((await results)[8]?.status).toBe("rejected");
  });
});
