import { READ_LEASE_MS } from "../../domain/transfers/download";
import { check, SyncCoordinatorApplicationError } from "../errors";
import type { EngineRuntime } from "../ports/runtime";

type Runtime = Pick<EngineRuntime, "scheduleTimer" | "now" | "reportError">;
type StorageBody = ReadableStream<Uint8Array>;
type ResponseSource = {
  sizeBytes: number;
  expiresAt: number;
  direct: boolean;
  signal?: AbortSignal;
  armExpiry?(): Promise<void>;
  open(signal: AbortSignal): Promise<StorageBody | null>;
  refresh(stopping: boolean): number;
  release(): Promise<void>;
};

// Read only in response to demand. The final storage chunk alone is
// insufficient to prove EOF, and opening the response cannot release a pin.
function ciphertextBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  size: number,
  hooks: {
    start(controller: ReadableStreamDefaultController<Uint8Array>): void;
    active(): boolean;
    finish(error?: unknown): Promise<void>;
    stop(): Promise<void>;
  },
) {
  let remaining = size;
  const failed = (error: unknown) => hooks.finish(error ?? new Error("Storage stream failed"));
  void reader.closed.catch(failed);
  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => hooks.start(controller),
      async pull(controller) {
        try {
          if (!hooks.active()) return;
          const chunk = await reader.read();
          if (!hooks.active()) return;
          if (chunk.done) {
            check(remaining === 0, "size_mismatch");
            controller.close();
            await hooks.finish();
          } else {
            remaining -= chunk.value.byteLength;
            check(remaining >= 0, "size_mismatch");
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          await failed(error);
        }
      },
      cancel: () => hooks.stop(),
    },
    { highWaterMark: 0 },
  );
}

type Active = { readId: string; stop(): Promise<void> };

// Admission protects opening the response. A separate registry lets slow
// bodies outlive admission without blocking quota reclamation. Shutdown
// drains both active streams and pending storage cancellations.
export class DownloadResponses {
  private readonly active = new Set<Active>();

  constructor(private readonly runtime: Runtime) {}

  async stop(readId?: string) {
    await Promise.all(
      [...this.active]
        .filter((item) => !readId || item.readId === readId)
        .map((item) => item.stop()),
    );
  }

  async stream(readId: string, source: ResponseSource) {
    const { runtime, active } = this;
    const { sizeBytes, direct, signal } = source;
    const abort = new AbortController();
    const interrupted = Promise.withResolvers<never>();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    let expiresAt = source.expiresAt;
    let clearTimer: (() => void) | undefined;
    let finished: Promise<void> | undefined;
    const item: Active = {
      readId,
      stop: () => finish(new SyncCoordinatorApplicationError("read_cancelled")),
    };
    const cancel = () => {
      void item.stop();
    };

    const opening = Promise.resolve().then(async () => {
      if (source.armExpiry) await source.armExpiry();
      check(!signal?.aborted && !finished, "read_cancelled");
      checkDeadline();
      return source.open(abort.signal);
    });

    async function cleanup(cancelStorage: boolean) {
      // R2 can deliver a body after abort. Keep its lease until that
      // body (or the reader already in use) has actually been cancelled.
      try {
        if (cancelStorage) {
          const storage = reader ?? (await opening.catch(() => null));
          await storage?.cancel();
        }
      } catch {
        // A failed stream can also reject cancel(). Its I/O has settled.
      } finally {
        clearTimer?.();
        await source.release();
      }
    }

    function finish(error?: unknown) {
      if (finished) return finished;
      const completion = Promise.withResolvers<void>();
      finished = completion.promise;
      signal?.removeEventListener("abort", cancel);
      if (!direct) clearTimer?.();
      if (error !== undefined) {
        if (output) output.error(error);
        else interrupted.reject(error);
        abort.abort();
      }
      // If the database or scheduler is unavailable, the durable expiry
      // still reclaims this response's pin after a restart.
      void cleanup(error !== undefined)
        .catch((error) => {
          runtime.reportError("[sync-coordinator] download cleanup failed", { error });
        })
        .finally(() => {
          active.delete(item);
          completion.resolve();
        });
      return finished;
    }

    function schedule() {
      const lead = direct ? READ_LEASE_MS / 2 : 0;
      clearTimer = runtime.scheduleTimer(
        () => {
          // Aborting a response may not immediately stop its storage I/O.
          // Continue protecting a direct key until cancellation settles.
          if (finished && !direct) return;
          try {
            expiresAt = source.refresh(!!finished);
            schedule();
          } catch (error) {
            if (finished) return;
            void finish(error);
            if (direct && expiresAt > runtime.now()) {
              try {
                expiresAt = source.refresh(true);
                schedule();
              } catch {
                // The stream is stopped. A failed renewal cannot be relied on.
              }
            }
          }
        },
        Math.max(0, expiresAt - runtime.now() - lead),
      );
    }

    // A suspended process can wake after its timer was due. Never return
    // another chunk under expired protection.
    function checkDeadline() {
      if (expiresAt <= runtime.now()) expiresAt = source.refresh(false);
    }

    active.add(item);
    signal?.addEventListener("abort", cancel);
    const timeout = runtime.scheduleTimer(() => {
      void finish(new SyncCoordinatorApplicationError("storage_timeout"));
    }, 10_000);
    try {
      schedule();
      const storage = await Promise.race([opening, interrupted.promise]);
      check(!finished, "read_cancelled");
      check(storage, "object_not_found");
      reader = storage.getReader();
      checkDeadline();
      const body = ciphertextBody(reader, sizeBytes, {
        start(controller) {
          output = controller;
        },
        active() {
          if (finished) return false;
          checkDeadline();
          return true;
        },
        finish,
        stop: () => item.stop(),
      });
      return { body, sizeBytes };
    } catch (error) {
      // Cancellation during open must unblock the caller even for a
      // provider that ignores AbortSignal. stop() still tracks cleanup.
      if (!finished) await finish(error ?? new Error("Storage open failed"));
      throw error;
    } finally {
      timeout();
    }
  }
}
