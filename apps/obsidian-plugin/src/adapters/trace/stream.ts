import { TraceArchive, traceRange, type TraceStream, type TraceSink } from "@synch/sync-runtime/trace";
import { TraceWriter, yieldHost } from "./writer";
import { readStartup, startupArchive } from "./startup";
import type { TraceExport } from "../../ui/contracts";

const SEAL_AFTER_MS = 30_000;
const PER_YIELD = 2;

export class TraceReader {
  private readonly lease;
  private timer?: number;
  private stopped = false;
  readonly done: Promise<void>;

  constructor(private readonly source: TraceStream, writer: TraceWriter) {
    this.lease = writer.acquire();
    this.done = this.listen().catch(() => this.lease.dropped()).finally(() => {
      this.cancelTimer();
      this.stopped = true;
      try { this.source.free(); } catch { this.lease.dropped(); }
      this.lease.close();
    });
  }

  recent(after: bigint) {
    return this.stopped || !this.lease.current() ? [] : this.source.recent(after);
  }

  capture(): TraceSink | undefined {
    if (this.stopped || !this.lease.current()) return;
    const epoch = this.source.epoch();
    return {
      issue: (phase, classification) => {
        if (!this.stopped && this.lease.current()) this.source.issue(epoch, phase, classification);
      },
      snapshot: event => {
        if (this.stopped || !this.lease.current()) return;
        const check = event.type === "file_snapshot_changed"
          ? event.check : "expectedCtime" in event ? "ctime" : "mtime";
        this.source.snapshot(epoch, event.path, event.stage, check);
      },
    };
  }

  private cancelTimer() {
    window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async listen() {
    while (!this.stopped) {
      const signal = await this.source.signal();
      if (this.stopped || signal === 0) return;
      this.cancelTimer();
      if (signal === 1) {
        this.timer = window.setTimeout(() => {
          this.timer = undefined;
          try { this.source.seal(); } catch { this.lease.dropped(); }
        }, SEAL_AFTER_MS);
      } else {
        this.drain(PER_YIELD);
        await yieldHost();
      }
    }
  }

  private drain(limit: number) {
    if (this.source.dropped()) this.lease.dropped();
    for (let i = 0; i < limit; i++) {
      const bytes = this.source.take();
      if (!bytes) return;
      this.lease.append(bytes);
    }
  }

  /** Snapshot or stop, after detaching producers on stop. Only sealed bytes
   * cross the Wasm boundary. Database work remains entirely asynchronous. */
  seal() {
    if (this.stopped) return;
    this.cancelTimer();
    try {
      this.source.seal();
      this.drain(Infinity);
    } catch { this.lease.dropped(); }
  }

  stop() {
    this.seal();
    this.stopped = true;
  }
}

/** Prepare an immutable, unfiltered snapshot. Only a second explicit action
 * can share these bytes. Clearing invalidates even a completed preview. */
export async function prepareExport(writer: TraceWriter, startupOnly: boolean): Promise<TraceExport> {
  writer.checkClear();
  const generation = writer.generation;
  const current = () => {
    writer.checkClear();
    return generation === writer.generation;
  };
  const { chunks: saved, generation: stored } = await writer.history();
  const chunks = startupOnly ? saved.filter(chunk => readStartup(chunk.bytes)) : saved;
  if (!chunks.length || !current()) throw new Error("No trace available");
  const ends = new Map<string, string>();
  let gaps = 0;
  const archive = startupOnly ? undefined : new TraceArchive();
  try {
    for (let i = 0; i < chunks.length; i++) {
      if (i && i % 8 === 0) await yieldHost();
      if (writer.generation !== generation) throw new Error("Trace was cleared");
      const { bytes, durable } = chunks[i];
      const range = startupOnly ? readStartup(bytes)! : traceRange(bytes);
      if ((ends.get(range.session) ?? "0") !== range.after) gaps++;
      ends.set(range.session, range.end);
      archive?.append(bytes, durable);
    }
  } catch (error) {
    archive?.free();
    throw error;
  }
  return {
    bytes: archive ? archive.finish() : startupArchive(chunks),
    memoryOnly: stored === undefined, mayShare: () => writer.mayShare(generation, stored),
    sessions: ends.size, gaps, startupOnly, current,
  };
}
