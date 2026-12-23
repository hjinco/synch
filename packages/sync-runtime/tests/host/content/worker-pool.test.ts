import { createDeferred } from "../../support/clock/deferred";
import { Buffer } from "node:buffer";
import { createTestContentRuntime } from "../../support/fixtures/content-runtime";
import { describe, expect, it, vi } from "bun:test";
import { encodeUtf8, Sha256WorkerPool, type Sha256WorkerLike } from "@synch/sync-runtime/content";

type HashMessage = { id: number; buffer: ArrayBuffer };
type HashResponse =
  | { id: number; digest: ArrayBuffer; buffer: ArrayBuffer }
  | { id: number; error: { name?: string; message?: string } };
type MessageListener = (event: MessageEvent<HashResponse>) => void;
type ErrorListener = (event: ErrorEvent | MessageEvent) => void;

interface WorkerTracker {
  posted?: () => void;
  active: number;
  maxActive: number;
}

class FakeHashWorker implements Sha256WorkerLike {
  private readonly messageListeners: MessageListener[] = [];
  private readonly errorListeners: ErrorListener[] = [];
  private readonly pending: HashMessage[] = [];

  constructor(private readonly tracker: WorkerTracker) {}

  postMessage(message: HashMessage, transfer: Transferable[] = []): void {
    if (!transfer.includes(message.buffer)) {
      throw new Error("hash input was not transferred");
    }

    this.pending.push(structuredClone(message, { transfer }));
    this.tracker.posted?.();
    this.tracker.active += 1;
    this.tracker.maxActive = Math.max(this.tracker.maxActive, this.tracker.active);
  }

  addEventListener(type: "message", listener: MessageListener): void;
  addEventListener(type: "error" | "messageerror", listener: ErrorListener): void;
  addEventListener(
    type: "message" | "error" | "messageerror",
    listener: MessageListener | ErrorListener,
  ): void {
    if (type === "message") {
      this.messageListeners.push(listener as MessageListener);
    } else {
      this.errorListeners.push(listener as ErrorListener);
    }
  }

  removeEventListener(type: "message", listener: MessageListener): void;
  removeEventListener(type: "error" | "messageerror", listener: ErrorListener): void;
  removeEventListener(
    type: "message" | "error" | "messageerror",
    listener: MessageListener | ErrorListener,
  ): void {
    const listeners = type === "message" ? this.messageListeners : this.errorListeners;
    const index = listeners.indexOf(listener as never);
    if (index >= 0) {
      listeners.splice(index, 1);
    }
  }

  terminate(): void {
    this.pending.length = 0;
  }

  async completeNext(): Promise<void> {
    const message = this.pending.shift();
    if (!message) {
      throw new Error("no pending hash job");
    }

    const digest = await crypto.subtle.digest("SHA-256", message.buffer);
    this.tracker.active -= 1;
    const data = structuredClone(
      { id: message.id, digest, buffer: message.buffer },
      { transfer: [digest, message.buffer] },
    );
    const event = { data } as MessageEvent<HashResponse>;
    for (const listener of this.messageListeners) {
      listener(event);
    }
  }

  failNextResponse(message = "hash failed"): void {
    const job = this.pending.shift();
    if (!job) {
      throw new Error("no pending hash job");
    }

    this.tracker.active -= 1;
    const event = {
      data: { id: job.id, error: { name: "HashError", message } },
    } as MessageEvent<HashResponse>;
    for (const listener of this.messageListeners) {
      listener(event);
    }
  }

  failWorker(message = "worker failed"): void {
    if (this.pending.length > 0) {
      this.pending.shift();
      this.tracker.active -= 1;
    }

    const event = { message } as ErrorEvent;
    for (const listener of this.errorListeners) {
      listener(event);
    }
  }
}

function workerPool(concurrency: number) {
  const tracker: WorkerTracker = { active: 0, maxActive: 0 };
  const workers: FakeHashWorker[] = [];
  const pool = new Sha256WorkerPool({
    concurrency,
    createWorker() {
      const worker = new FakeHashWorker(tracker);
      workers.push(worker);
      return worker;
    },
  });
  return { tracker, workers, pool };
}

describe("Sha256WorkerPool", () => {
  it("keeps detached inputs charged until the worker returns or terminates", async () => {
    for (const shutdown of [false, true]) {
      const { tracker, workers, pool } = workerPool(1);
      const posted = createDeferred();
      tracker.posted = posted.resolve;
      const runtime = createTestContentRuntime({ maxBytesInFlight: 3, hasher: pool });
      const bytes = encodeUtf8("one");
      const first = runtime.hashFile(3, async () => bytes);
      await posted.promise;
      expect(bytes.byteLength).toBe(0);
      const read = vi.fn(async () => encodeUtf8("two"));
      const queued = runtime.hashFile(3, read);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(read).not.toHaveBeenCalled();
      if (shutdown) {
        pool.dispose();
        await expect(first).rejects.toThrow("disposed");
        await expect(queued).rejects.toThrow("disposed");
      } else {
        const next = createDeferred();
        tracker.posted = next.resolve;
        await workers[0]?.completeNext();
        await first;
        await next.promise;
        expect(read).toHaveBeenCalledOnce();
        await workers[0]?.completeNext();
        await queued;
        pool.dispose();
      }
      expect(read).toHaveBeenCalledOnce();
    }
  });

  it("copies for hash and transfers a full input only when returning its bytes", async () => {
    const { workers, pool } = workerPool(1);
    const input = Buffer.from(new ArrayBuffer(3));
    input.set(encodeUtf8("one"));
    const hash = pool.hash(input);
    expect(input.byteLength).toBe(3);
    await workers[0]?.completeNext();
    const returned = pool.hashAndReturnBytes(input);
    expect(input.byteLength).toBe(0);
    await workers[0]?.completeNext();
    expect(await returned).toEqual({ hash: await hash, bytes: encodeUtf8("one") });
    pool.dispose();
  });

  it("transfers only the requested view and leaves adjacent bytes attached", async () => {
    const { workers, pool } = workerPool(1);
    const backing = encodeUtf8("xoney");
    const view = Buffer.from(backing.buffer, 1, 3);
    const returned = pool.hashAndReturnBytes(view);
    await workers[0]?.completeNext();
    expect((await returned).bytes).toEqual(encodeUtf8("one"));
    expect(backing).toEqual(encodeUtf8("xoney"));
    pool.dispose();
  });

  it("keeps hashing bounded and continues queued jobs", async () => {
    const { tracker, workers, pool } = workerPool(2);

    const first = pool.hashAndReturnBytes(encodeUtf8("one"));
    const second = pool.hashAndReturnBytes(encodeUtf8("two"));
    const third = pool.hashAndReturnBytes(encodeUtf8("three"));
    await Promise.resolve();

    expect(tracker.active).toBe(2);
    expect(tracker.maxActive).toBe(2);

    await workers[0]?.completeNext();
    await Promise.resolve();
    expect(tracker.active).toBe(2);

    await workers[1]?.completeNext();
    await workers[0]?.completeNext();

    await expect(first).resolves.toMatchObject({
      hash: "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed",
    });
    await expect(second).resolves.toMatchObject({
      hash: "3fc4ccfe745870e2c0d99f71f30ff0656c8dedd41cc1d7d3d376b0dbe685e2f3",
    });
    await expect(third).resolves.toMatchObject({
      hash: "8b5b9db0c13db24256c829aa364aa90c6d2eba318b9232a4ab9313b954d3555f",
    });
    pool.dispose();
  });

  it("rejects queued jobs in order before active jobs on disposal", async () => {
    const { pool } = workerPool(1);
    const reason = new Error("stopped");
    const rejected: string[] = [];
    const jobs = ["active", "first", "second"].map((name) =>
      pool.hash(encodeUtf8(name)).catch((error: unknown) => {
        rejected.push(name);
        return error;
      }),
    );

    pool.dispose(reason);
    const errors = await Promise.all(jobs);
    expect(rejected).toEqual(["first", "second", "active"]);
    for (const error of errors) expect(error).toBe(reason);
    await expect(pool.hash(encodeUtf8("later"))).rejects.toBe(reason);
  });

  it("propagates a worker response error to the right request", async () => {
    const { workers, pool } = workerPool(1);

    const failed = pool.hash(encodeUtf8("failed"));
    const continued = pool.hash(encodeUtf8("continued"));
    await Promise.resolve();
    workers[0]?.failNextResponse();

    await expect(failed).rejects.toMatchObject({ name: "HashError", message: "hash failed" });
    await workers[0]?.completeNext();
    await expect(continued).resolves.toBe(
      "0dec6069d55174d6223c08b49a7cfc291aefc5cd366d7c8f7b0606325e92e6ea",
    );
    pool.dispose();
  });

  it("replaces a failed worker so queued requests do not remain pending", async () => {
    const { workers, pool } = workerPool(1);

    const failed = pool.hash(encodeUtf8("failed"));
    const continued = pool.hash(encodeUtf8("continued"));
    await Promise.resolve();
    workers[0]?.failWorker();

    await expect(failed).rejects.toThrow("worker failed");
    expect(workers).toHaveLength(2);
    await workers[1]?.completeNext();
    await expect(continued).resolves.toBe(
      "0dec6069d55174d6223c08b49a7cfc291aefc5cd366d7c8f7b0606325e92e6ea",
    );
    pool.dispose();
  });
});
