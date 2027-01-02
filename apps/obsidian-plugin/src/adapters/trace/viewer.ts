import type { SynchSyncLogs } from "../../ui/contracts";
import type { Chunk } from "./database";
import type { TraceReader } from "./stream";
import { Timeline } from "./view";
import { type TraceWriter, yieldHost } from "./writer";

const VIEW_CHUNKS = 32;
const REFRESH_MS = 500;
export type LiveSession = { id: string; reader: TraceReader };

/** Exists only while a log view is requested. Never seals the active chunk. */
export class TraceViewer {
  private timeline = new Timeline();
  private generation: number;
  private loaded = false;
  private loading?: Promise<void>;
  private readonly unsubscribe;
  private timer?: number;
  private pending: Chunk[] = [];
  private failed = false;
  private disposed = false;

  constructor(
    private readonly writer: TraceWriter,
    private readonly startupOnly: boolean,
    private readonly current: () => LiveSession | undefined,
    private readonly notify: () => void,
  ) {
    this.generation = writer.generation;
    this.unsubscribe = writer.subscribe(chunk => {
      if (this.generation !== writer.generation) this.reset();
      if (!chunk) return this.notify();
      if (this.loading) {
        if (this.pending.length === VIEW_CHUNKS) {
          this.pending.shift();
          this.timeline.partial = true;
        }
        this.pending.push(chunk);
      } else {
        // Don't decode in a host callback (including shutdown).
        const generation = this.generation;
        queueMicrotask(() => {
          if (!this.disposed && generation === this.generation) {
            this.read(chunk);
            this.notify();
          }
        });
      }
    });
  }

  load() {
    if (this.loaded) return Promise.resolve();
    return this.loading ??= this.restore(this.generation);
  }

  private async restore(generation: number) {
    const saved = await this.writer.snapshot(VIEW_CHUNKS);
    for (let index = 0; index < saved.length; index++) {
      if (this.disposed || generation !== this.generation) return;
      this.read(saved[index]);
      if ((index + 1) % 2 === 0) await yieldHost();
    }
    if (this.disposed || generation !== this.generation) return;
    if (saved.length === VIEW_CHUNKS) this.timeline.partial = true;
    const seen = new Set(saved.map(chunk => chunk.id));
    for (const chunk of this.pending) if (!seen.has(chunk.id)) this.read(chunk);
    this.pending = [];
    this.loading = undefined;
    this.loaded = true;
    this.refresh();
    this.notify();
  }

  private read(chunk: Chunk) {
    try { this.timeline.read(chunk.bytes, this.startupOnly); }
    catch { this.failed = true; }
  }

  private refresh() {
    const live = this.current();
    if (!live || this.loading) return;
    try {
      const rows = live.reader.recent(this.timeline.through(live.id));
      if (this.timeline.append(live.id, rows)) this.notify();
    } catch {
      this.failed = true;
      this.notify();
    }
  }

  watch() {
    window.clearInterval(this.timer);
    this.timer = undefined;
    if (this.current()) this.timer = window.setInterval(() => this.refresh(), REFRESH_MS);
  }

  private reset() {
    this.generation = this.writer.generation;
    this.timeline = new Timeline();
    this.pending = [];
    this.failed = false;
    this.loading = undefined;
    this.loaded = true;
  }

  snapshot(): SynchSyncLogs {
    return {
      records: this.timeline.records,
      generation: this.generation,
      partial: this.timeline.partial,
      degraded: this.failed || this.writer.degraded,
      startupOnly: this.startupOnly,
    };
  }

  close() {
    this.disposed = true;
    this.unsubscribe();
    window.clearInterval(this.timer);
  }
}
