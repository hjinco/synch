import type { HttpClient, HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";

type Boundary = "commit" | "upload" | "download";
type Result<T> = Promise<T> | T;
type Before = (input: HttpRequestInput) => Result<void | HttpResponseLike>;
type After = (input: HttpRequestInput, reply: HttpResponseLike) => Result<void>;

class Pause {
  readonly ready = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();

  constructor(public remaining: number) {}

  hit() {
    if (!this.remaining) return;
    this.remaining--;
    if (this.remaining === 0) this.ready.resolve();
    return this.release.promise;
  }
}

/** Device-local controls live outside the benchmark and production transports. */
export class NetworkControls implements HttpClient {
  private readonly pauses = new Map<Boundary, Pause>();
  private readonly before = new Set<Before>();
  private readonly after = new Set<After>();
  private failure?: { attempt: number; response: HttpResponseLike; triggered: boolean };
  private dropped?: { minimum: number; count: number };
  private closed = false;
  private active = 0;
  private puts = 0;

  constructor(private readonly transport: HttpClient) {}

  get outstanding() {
    return this.active;
  }
  get uploadAttempts() {
    return this.puts;
  }
  get waiting() {
    return this.pauses.size > 0;
  }
  get awaitingCommitReply() {
    return !!this.dropped && !this.dropped.count;
  }

  beforeRequest(hook: Before) {
    this.before.add(hook);
    return () => {
      this.before.delete(hook);
    };
  }

  afterResponse(hook: After) {
    this.after.add(hook);
    return () => {
      this.after.delete(hook);
    };
  }

  /** Hold the first matching operations until the action finishes. Count
   * concurrent arrivals, so the test never needs to choose their order. */
  async during<T>(
    point: Boundary,
    run: () => Promise<T>,
    action: () => Result<void>,
    { count = 1, timeoutMs = 10_000 } = {},
  ): Promise<T> {
    if (this.closed) throw new Error("Network is closed");
    if (this.pauses.has(point)) throw new Error(`Already waiting for ${point}`);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid boundary count");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error("Invalid boundary timeout");
    }
    const pause = new Pause(count);
    this.pauses.set(point, pause);
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      deadline.reject(
        new Error(`Timed out waiting for ${point} (${count - pause.remaining}/${count})`),
      );
    }, timeoutMs);
    const work = Promise.resolve().then(run);
    try {
      await Promise.race([
        pause.ready.promise,
        deadline.promise,
        work.then(() => {
          throw new Error(`Operation finished before ${point}`);
        }),
      ]);
      try {
        await action();
      } catch (error) {
        // Give released requests the rest of the timeout to finish. A
        // stalled operation or late rejection must not hide the assertion.
        pause.release.resolve();
        await Promise.race([work, deadline.promise]).catch(() => {});
        throw error;
      }
    } finally {
      clearTimeout(timer);
      this.pauses.delete(point);
      pause.release.resolve();
    }
    return work;
  }

  /** Reject exactly one binary PUT, including a batched PUT, before it reaches the server. */
  async failUpload<T>(code: "unavailable" | "quota_exceeded", run: () => Promise<T>, skip = 0) {
    if (this.closed) throw new Error("Network is closed");
    if (this.failure) throw new Error("An upload failure is already armed");
    if (!Number.isSafeInteger(skip) || skip < 0) throw new Error("Invalid upload skip");
    const json = { error: code };
    const failure = {
      attempt: this.puts + skip + 1,
      response: { status: code === "quota_exceeded" ? 413 : 503, json, text: JSON.stringify(json) },
      triggered: false,
    };
    this.failure = failure;
    try {
      const result = await run();
      if (!failure.triggered)
        throw new Error(`Operation finished before upload ${failure.attempt}`);
      return result;
    } finally {
      this.failure = undefined;
    }
  }

  /** Disconnect after the server accepts a commit, before the runtime gets its receipt. */
  async loseCommitReply<T>(run: () => Promise<T>, minimum = 1) {
    if (this.closed) throw new Error("Network is closed");
    if (this.dropped) throw new Error("A lost commit reply is already armed");
    if (!Number.isSafeInteger(minimum) || minimum < 1) throw new Error("Invalid commit size");
    const dropped = { minimum, count: 0 };
    this.dropped = dropped;
    try {
      const result = await run();
      if (!dropped.count) throw new Error(`No commit accepted at least ${minimum} mutations`);
      return { result, lost: dropped.count };
    } finally {
      this.dropped = undefined;
    }
  }

  dropReply(frame: Record<string, unknown>) {
    if (
      !this.dropped ||
      this.dropped.count ||
      frame.type !== "commit_mutations_committed" ||
      !Array.isArray(frame.results)
    )
      return false;
    const accepted = frame.results.filter((item) => item?.status === "accepted").length;
    if (accepted < this.dropped.minimum) return false;
    this.dropped.count = accepted;
    return true;
  }

  beforeSend(text: string) {
    const pause = this.pauses.get("commit");
    if (pause && JSON.parse(text).type === "commit_mutations") return pause.hit();
  }

  async request(input: HttpRequestInput) {
    if (this.closed) throw new Error("Network is closed");
    this.active++;
    try {
      if (input.method === "PUT" && input.body instanceof ArrayBuffer) {
        const attempt = ++this.puts;
        const failure = this.failure;
        const hold = this.pauses.get("upload")?.hit();
        if (hold) {
          await hold;
          if (this.closed) throw new Error("Network closed during upload");
        }
        if (failure?.attempt === attempt) {
          failure.triggered = true;
          return failure.response;
        }
      }
      for (const hook of this.before) {
        const reply = await hook(input);
        if (reply) return reply;
      }
      const reply = await this.transport.request(input);
      if (
        reply.status === 200 &&
        (((!input.method || input.method === "GET") &&
          (input.url.includes("/objects/") || input.url.includes("/blobs/"))) ||
          (input.method === "POST" && input.url.endsWith("/roots/batch")))
      ) {
        const hold = this.pauses.get("download")?.hit();
        if (hold) {
          await hold;
          if (this.closed) throw new Error("Network closed during download");
        }
      }
      for (const hook of this.after) await hook(input, reply);
      return reply;
    } finally {
      this.active--;
    }
  }

  close() {
    this.closed = true;
    for (const [point, pause] of this.pauses) {
      pause.ready.reject(new Error(`Network closed before ${point}`));
      pause.release.resolve();
    }
    this.pauses.clear();
    this.before.clear();
    this.after.clear();
  }
}
