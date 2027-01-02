import type { Plugin } from "obsidian";
import { getOrCreateSecretScopeId } from "../secret-scope";
import { ClearMarker } from "./clears";
import { HistoryCleared, MAX_CHUNK, MAX_SEGMENTS, TraceDatabase, type Chunk, type Database } from "./database";

const READ_TIMEOUT_MS = 750;
const PENDING_BYTES = 12 * MAX_CHUNK;
const MAX_PENDING = 64;
const key = Symbol.for("synch.trace.writer");
type Rotation = "cleared" | "missing-marker";
type TraceHost = Plugin["app"] & { [key]?: Map<string, TraceWriter> };

export interface StoredChunk extends Chunk {
  durable: boolean;
}

/** One active transaction per vault, including during a plugin reload. */
export function writerFor(plugin: Plugin) {
  const host = plugin.app as TraceHost;
  const scope = getOrCreateSecretScopeId(plugin);
  const writers = host[key] ??= new Map<string, TraceWriter>();
  const writer = writers.get(scope) ?? new TraceWriter(new TraceDatabase(scope), new ClearMarker(host));
  writers.set(scope, writer);
  return writer;
}

export function unavailableWriter() {
  const fail = async (): Promise<never> => { throw new Error("Trace storage unavailable"); };
  return new TraceWriter({ generation: fail, append: fail, read: fail, clear: fail, close() {} });
}

export function yieldHost() {
  return new Promise<void>(resolve => window.setTimeout(resolve, 0));
}

export class TraceWriter {
  private epoch = 0;
  private leases = 0;
  private reads = 0;
  private blocked = false;
  private unwatch?: () => void;
  private readonly rotations = new Set<(reason: Rotation) => void>();
  private lastGeneration?: string;
  private fence?: Promise<string | undefined>;
  private pending: Chunk[] = [];
  private size = 0;
  private active?: Chunk;
  private writing?: Promise<void>;
  private clearing?: Promise<string>;
  private suspended = false;
  private lost = false;
  private readonly listeners = new Set<(chunk?: Chunk) => void>();

  constructor(private readonly db: Database, private readonly marker?: ClearMarker) {}

  private watchClears() {
    if (this.listeners.size || this.rotations.size) {
      this.unwatch ??= this.marker?.listen(() => this.checkClear());
    } else {
      this.unwatch?.();
      this.unwatch = undefined;
    }
  }

  checkClear() {
    const generation = this.marker?.changed();
    if (generation && !this.clearing) this.externalClear(generation);
  }

  onExternalClear(rotate: (reason: Rotation) => void) {
    this.rotations.add(rotate);
    this.watchClears();
    return () => {
      this.rotations.delete(rotate);
      this.watchClears();
    };
  }

  private externalClear(generation: string, reason: Rotation = "cleared") {
    this.reset();
    this.lastGeneration = generation;
    this.fence = Promise.resolve(generation);
    this.lost = reason === "missing-marker" || (this.leases > 0 && !this.rotations.size);
    this.invalidated(reason);
  }

  private invalidated(reason: Rotation = "cleared") {
    this.notify();
    // A rotation replaces its own listener, so only visit original leases.
    const current = [...this.rotations];
    for (const rotate of current) {
      try { rotate(reason); } catch { this.lost = true; }
    }
  }

  get generation() { return this.epoch; }
  get degraded() { return this.suspended || this.lost; }

  subscribe(listener: (chunk?: Chunk) => void) {
    this.listeners.add(listener);
    this.watchClears();
    return () => {
      this.listeners.delete(listener);
      this.watchClears();
    };
  }

  private notify(chunk?: Chunk) {
    for (const listener of this.listeners) {
      try { listener(chunk); } catch { /* A view cannot interrupt a writer. */ }
    }
  }

  private boundary() {
    if (this.fence) return this.fence;
    const marker = this.marker;
    // Retain an authoritative generation even when its local marker
    // could not be published. A later lease must not rotate repeatedly.
    const initial = this.lastGeneration ?? marker?.generation;
    const epoch = this.epoch;
    const boundary = this.db.generation().then(generation => {
      if (epoch !== this.epoch || this.fence !== boundary) return;
      this.checkClear();
      if (epoch !== this.epoch) return;
      // A clear may have committed while this read was blocked, even
      // if the other window could not publish its localStorage marker.
      // Never relabel already captured bytes with that new generation.
      if (marker && initial !== generation) {
        this.externalClear(generation, "missing-marker");
        return;
      }
      return generation;
    }).catch(() => undefined);
    this.fence = boundary;
    return boundary;
  }

  acquire() {
    this.leases++;
    const epoch = this.epoch;
    void this.boundary();
    let closed = false;
    return {
      current: () => !closed && epoch === this.epoch,
      append: (bytes: Uint8Array) => {
        if (closed || epoch !== this.epoch) return;
        if (!bytes.length || bytes.byteLength > MAX_CHUNK) {
          this.lost = true;
          return;
        }
        while (this.size + bytes.byteLength > PENDING_BYTES || this.pending.length >= MAX_PENDING) {
          const dropped = this.pending.shift();
          if (!dropped) break;
          this.size -= dropped.bytes.byteLength;
          this.lost = true;
        }
        const chunk = { id: crypto.randomUUID(), bytes };
        this.pending.push(chunk);
        this.size += bytes.byteLength;
        this.schedule();
        this.notify(chunk);
      },
      dropped: () => {
        if (!closed && epoch === this.epoch) {
          this.lost = true;
          this.notify();
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.leases--;
        this.release();
      },
    };
  }

  private release() {
    if (!this.reads && !this.leases && !this.writing && !this.clearing) {
      this.db.close();
      if (!this.pending.length && !this.active) this.fence = undefined;
    }
  }

  private schedule() {
    if (this.writing || !this.pending.length || this.suspended || this.clearing) return;
    this.writing = this.write(this.epoch).finally(() => {
      this.writing = undefined;
      this.schedule();
      this.release();
    });
  }

  private async write(epoch: number) {
    try {
      // A clear fences the next lease and awaits this writer. Capturing
      // that next fence after yielding would make both wait on each other.
      const boundary = this.boundary();
      await yieldHost();
      const generation = await boundary;
      if (epoch !== this.epoch) return;
      if (generation === undefined) throw new Error("Storage unavailable");
      const chunk = this.pending.shift();
      if (!chunk) return;
      this.size -= chunk.bytes.byteLength;
      this.active = chunk;
      await this.db.append(generation, chunk);
      if (epoch === this.epoch) this.active = undefined;
    } catch (error) {
      if (epoch === this.epoch) {
        if (error instanceof HistoryCleared) {
          this.externalClear(error.generation);
          return;
        }
        // Keep the failed in-flight chunk and the newest bounded tail. No
        // automatic retry loop on quota exhaustion or unavailable storage.
        this.suspended = true;
        this.notify();
      }
    }
  }

  /** A blocked database must not strand the visible history or export.
   * Keep only one timed-out request alive, discard late responses, and
   * preserve the pending tail even if the initial fence could not load. */
  private async read(limit: number, epoch: number) {
    if (this.blocked) return;
    this.reads++;
    const fence = this.fence;
    const load = async () => {
      await this.clearing;
      if (epoch !== this.epoch) return;
      const [saved, expected] = await Promise.all([this.db.read(limit), fence]);
      return { saved, expected };
    };
    let timer: number | undefined;
    let timedOut = false;
    const request = load().finally(() => {
      this.reads--;
      if (timedOut) this.blocked = false;
      this.release();
    });
    try {
      const result = await Promise.race([
        request,
        new Promise<undefined>(resolve => {
          timer = window.setTimeout(() => {
            timedOut = this.blocked = true;
            resolve(undefined);
          }, READ_TIMEOUT_MS);
        }),
      ]);
      if (epoch !== this.epoch) return;
      if (result) {
        const { expected, saved } = result;
        if (expected !== undefined && expected !== saved.generation) {
          this.externalClear(saved.generation);
          return;
        }
        return saved;
      }
    } catch { /* Show the bounded memory-only tail below. */ }
    finally { window.clearTimeout(timer); }
    if (epoch === this.epoch) {
      this.lost = true;
      this.notify();
    }
  }

  /** A user-initiated snapshot includes frames committed while reading only once. */
  async snapshot(limit = MAX_SEGMENTS): Promise<StoredChunk[]> {
    return (await this.history(limit)).chunks;
  }

  async history(limit = MAX_SEGMENTS) {
    this.checkClear();
    const epoch = this.epoch;
    const pending = this.active ? [this.active, ...this.pending] : [...this.pending];
    const result = await this.read(limit, epoch);
    if (epoch !== this.epoch) return { chunks: [], generation: undefined };
    const saved = result?.chunks ?? [];
    const known = new Set(saved.map(chunk => chunk.id));
    const chunks = [
      ...saved.map(chunk => ({ ...chunk, durable: true })),
      ...pending.filter(chunk => !known.has(chunk.id)).map(chunk => ({ ...chunk, durable: false })),
    ].slice(-limit);
    return { chunks, generation: result?.generation };
  }

  async mayShare(epoch: number, generation: string | undefined) {
    this.checkClear();
    if (epoch !== this.epoch) return false;
    // A memory-only snapshot has no durable checkpoint to compare. Require
    // the clear marker to remain readable if there is a persistent store.
    if (generation === undefined) return this.marker?.readable ?? true;
    // Re-read only the authoritative generation. A missing cross-window
    // notification must never allow sharing previously deleted history.
    const latest = await this.read(0, epoch);
    if (!latest || epoch !== this.epoch) return false;
    if (latest.generation !== generation) {
      this.externalClear(latest.generation);
      return false;
    }
    return true;
  }

  private reset() {
    this.epoch++;
    this.pending = [];
    this.active = undefined;
    this.size = 0;
    this.suspended = false;
    this.lost = false;
  }

  clear(): Promise<string> {
    if (this.clearing) return this.clearing;
    this.reset();
    const clear = Promise.resolve(this.writing).then(() => this.db.clear());
    this.fence = clear.catch(() => undefined);
    const done = (failed: boolean) => {
      this.clearing = undefined;
      this.suspended = failed;
      this.schedule();
      this.release();
      this.notify();
    };
    this.clearing = clear.then(generation => {
      this.lastGeneration = generation;
      const published = this.marker?.publish(generation) ?? true;
      done(false);
      if (!published) throw new Error("Could not invalidate other log viewers");
      return generation;
    }, (error: unknown) => {
      done(true);
      throw error;
    });
    this.invalidated();
    return this.clearing;
  }

  // Used by explicit shutdown/tests only. Transfer callers never await this.
  async idle() {
    while (this.writing) await this.writing;
  }
}
