import { BLOCK_OVERHEAD } from "../../../server/engine";
import type { R2BlobObjectStorage } from "./r2-object-storage";

const IDLE_MS = 30_000;

// The prefix alone cannot become an R2 object. Keep the final byte until
// the coordinator has rechecked the reservation and persisted its I/O pin.
export class StreamedPut {
  private prefix?: {
    writer: WritableStreamDefaultWriter<Uint8Array>;
    result: ReturnType<R2BlobObjectStorage["putVerified"]>;
  };
  private tail?: Uint8Array<ArrayBuffer>;
  private failed = false;

  constructor(
    private readonly storage: R2BlobObjectStorage,
    private readonly key: string,
    private readonly size: number,
    private readonly checksum: Uint8Array,
  ) {}

  private start(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const fixed = new FixedLengthStream(this.size);
    const writer = fixed.writable.getWriter();
    const result = this.storage.putVerified(this.key, fixed.readable, this.size, this.checksum);
    const fail = (error: unknown) => {
      if (this.failed) return;
      this.failed = true;
      // R2 may fail before acquiring the stream, or while input is stalled.
      void writer.abort(error).catch(() => {});
      if (!fixed.readable.locked) void fixed.readable.cancel(error).catch(() => {});
      void reader.cancel(error).catch(() => {});
    };
    void result.then((outcome) => {
      if (outcome === "checksum_mismatch" && !this.tail) fail(new Error("R2 rejected upload"));
    }, fail);
    void writer.closed.catch(fail);
    return { writer, result };
  }

  async prepare(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
    if (signal.aborted) return "upload_cancelled";
    const reader = body.getReader();
    const abort = () => {
      void reader.cancel().catch(() => {});
      void this.prefix?.writer.abort().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    const idle = watchInactivity(abort);
    let remaining = this.size;
    let tail: Uint8Array<ArrayBuffer> | undefined;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (idle.timedOut) return "storage_timeout";
        if (signal.aborted) return "upload_cancelled";
        if (this.failed) return "object_write_failed";
        if (done) break;
        if (!value.length) continue;
        idle.progress();
        remaining -= value.length;
        if (remaining < 0) return "size_mismatch";
        // A small file may arrive in one chunk. Keep that chunk intact
        // and avoid opening R2 at all for trailing data.
        if (!remaining && !this.prefix && this.size <= 64 * 1024 + BLOCK_OVERHEAD) {
          tail = new Uint8Array(value);
          continue;
        }
        if (!remaining) tail = Uint8Array.of(value[value.length - 1]);
        const part = remaining ? value : value.subarray(0, -1);
        this.prefix ??= this.start(reader);
        if (part.length) {
          // R2 can cancel its reader before the PUT promise rejects.
          try {
            await this.prefix.writer.write(part);
            idle.progress();
          } catch {
            if (idle.timedOut) return "storage_timeout";
            return signal.aborted ? "upload_cancelled" : "object_write_failed";
          }
        }
      }
      if (!tail) return "size_mismatch";
      this.tail = tail;
      return null;
    } catch {
      if (idle.timedOut) return "storage_timeout";
      return this.failed && !signal.aborted ? "object_write_failed" : "upload_cancelled";
    } finally {
      idle.stop();
      signal.removeEventListener("abort", abort);
      reader.releaseLock();
    }
  }

  async finish(key: string, signal: AbortSignal) {
    if (key !== this.key || !this.tail) throw new Error("No matching upload");
    const tail = this.tail;
    this.tail = undefined;
    // A rejected prefix cannot have stored the final byte. Once that
    // byte has been dispatched, failures need durable reconciliation.
    if (this.failed || signal.aborted) return "absent" as const;
    if (!this.prefix)
      return this.storage.putVerified(key, new Response(tail).body!, this.size, this.checksum);
    // A single byte cannot be partially accepted by the local fixed
    // stream. A cancelled reader may surface only at this write.
    const abort = () => this.close();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, IDLE_MS);
    try {
      await this.prefix.writer.write(tail);
    } catch {
      return "absent" as const;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    // R2 can reject the digest while the fixed stream is closing.
    try {
      await this.prefix.writer.close();
    } catch (error) {
      if ((await this.prefix.result) === "checksum_mismatch") return "checksum_mismatch" as const;
      throw error;
    }
    return this.prefix.result;
  }

  close() {
    // finish() awaits any dispatched PUT. A discarded prefix cannot be
    // stored, even if R2 has stopped consuming and never acknowledges it.
    void this.prefix?.writer.abort().catch(() => {});
  }
}

function watchInactivity(abort: () => void) {
  // Neither side has to settle immediately after a stalled read.
  // Bound inactivity, not the total duration of a slow upload.
  let lastProgress = Date.now();
  let timedOut = false;
  const checkProgress = () => {
    const left = lastProgress + IDLE_MS - Date.now();
    if (left > 0) timer = setTimeout(checkProgress, left);
    else {
      timedOut = true;
      abort();
    }
  };
  let timer = setTimeout(checkProgress, IDLE_MS);
  return {
    get timedOut() {
      return timedOut;
    },
    progress() {
      lastProgress = Date.now();
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
