import Dexie, { type Table } from "dexie/dist/dexie.mjs";

export const STORAGE_BYTES = 32 * 1024 * 1024;
export const MAX_SEGMENTS = 4096;
export const MAX_CHUNK = 64 * 1024;

export interface Chunk {
  id: string;
  bytes: Uint8Array;
}

interface Head {
  generation: string;
  size: number;
  first: number;
  next: number;
}

function empty(generation: string): Head {
  return { generation, size: 0, first: 1, next: 1 };
}

export class HistoryCleared extends Error {
  constructor(readonly generation: string) { super("Trace history was cleared"); }
}

export interface Database {
  generation(): Promise<string>;
  append(generation: string, chunk: Chunk): Promise<void>;
  clear(): Promise<string>;
  read(limit?: number): Promise<{ generation: string; chunks: Chunk[] }>;
  close(): void;
}

/** Never reuse the vault, journal or legacy diagnostics transaction. */
export class TraceDatabase implements Database {
  private readonly db: Dexie;
  private readonly chunks: Table<Chunk, number>;
  private readonly meta: Table<Head, number>;

  constructor(scope: string) {
    this.db = new Dexie(`synch:trace:${scope}`);
    this.db.version(1).stores({ chunks: "", meta: "" });
    this.chunks = this.db.table("chunks");
    this.meta = this.db.table("meta");
  }

  async generation() {
    const head = await Dexie.ignoreTransaction(() => this.meta.get(0));
    return head?.generation ?? "";
  }

  async append(generation: string, chunk: Chunk) {
    if (chunk.bytes.byteLength > MAX_CHUNK) throw new Error("Oversized trace segment");
    await Dexie.ignoreTransaction(() =>
      this.db.transaction("rw", this.chunks, this.meta, async () => {
        const head = await this.meta.get(0) ?? empty("");
        if (head.generation !== generation) throw new HistoryCleared(head.generation);
        await this.chunks.add(chunk, head.next++);
        head.size += chunk.bytes.byteLength;
        while (head.size > STORAGE_BYTES || head.next - head.first > MAX_SEGMENTS) {
          const old = await this.chunks.get(head.first);
          if (!old) throw new Error("Missing trace segment");
          head.size -= old.bytes.byteLength;
          await this.chunks.delete(head.first++);
        }
        await this.meta.put(head, 0);
      })
    );
  }

  async clear() {
    const generation = crypto.randomUUID();
    await Dexie.ignoreTransaction(() =>
      this.db.transaction("rw", this.chunks, this.meta, async () => {
        await this.chunks.clear();
        await this.meta.put(empty(generation), 0);
      })
    );
    return generation;
  }

  async read(limit = MAX_SEGMENTS) {
    return Dexie.ignoreTransaction(() =>
      this.db.transaction("r", this.meta, this.chunks, async () => ({
        generation: (await this.meta.get(0))?.generation ?? "",
        chunks: (await this.chunks.orderBy(":id").reverse().limit(limit).toArray()).reverse(),
      }))
    );
  }

  close() {
    this.db.close({ disableAutoOpen: false });
  }
}
