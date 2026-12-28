import { describe, expect, it, vi } from "bun:test";
import { createTestPlugin } from "../../test-support/test-plugin";
import { MAX_CHUNK, TraceDatabase, type Chunk } from "./database";
import { TraceWriter, writerFor } from "./writer";

function memory() {
  const rows: Chunk[] = [];
  let generation = "vault";
  return {
    generation: async () => generation,
    append: async (_generation: string, chunk: Chunk) => { rows.push(chunk); },
    clear: async () => { rows.length = 0; generation = "cleared"; return generation; },
    read: async () => ({ generation, chunks: rows.slice() }),
    close: vi.fn(),
  };
}

describe("sealed trace storage", () => {
  it("pins at most one blocked write and retains a bounded recent tail", async () => {
    const db = memory();
    const writer = new TraceWriter(db);
    const lease = writer.acquire();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const append = db.append;
    const write = vi.spyOn(db, "append").mockImplementationOnce(async (generation, chunk) => {
      started.resolve();
      await release.promise;
      await append(generation, chunk);
    });
    lease.append(Uint8Array.of(0));
    await started.promise;
    for (let i = 1; i <= 50; i++) lease.append(new Uint8Array(MAX_CHUNK).fill(i));
    expect(write).toHaveBeenCalledTimes(1);
    const snapshot = await writer.snapshot();
    expect(snapshot.length).toBe(13);
    expect(snapshot[0].bytes[0]).toBe(0);
    expect(snapshot[1].bytes[0]).toBe(39);
    expect(snapshot.at(-1)?.bytes[0]).toBe(50);
    expect(snapshot.every(frame => !frame.durable)).toBe(true);
    expect(writer.degraded).toBe(true);
    release.resolve();
    lease.close();
    await writer.idle();
    expect((await writer.snapshot()).map(c => c.bytes[0])).toEqual(snapshot.map(c => c.bytes[0]));
  });

  it("finishes a clear requested while a write is still yielding before its first transaction", async () => {
    const db = memory();
    const writer = new TraceWriter(db);
    const lease = writer.acquire();
    lease.append(Uint8Array.of(1));
    lease.close();
    const clearing = writer.clear();
    const fresh = writer.acquire();
    fresh.append(Uint8Array.of(2));
    await clearing;
    await writer.idle();
    expect((await writer.snapshot()).map(row => row.bytes[0])).toEqual([2]);
    fresh.close();
  });

  it("never restores a cleared batch, including late callbacks from the old interval", async () => {
    const db = memory();
    const writer = new TraceWriter(db);
    const first = writer.acquire();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const append = db.append;
    vi.spyOn(db, "append").mockImplementationOnce(async (generation, chunk) => {
      started.resolve();
      await release.promise;
      await append(generation, chunk);
    });
    first.append(Uint8Array.of(1));
    await started.promise;
    first.append(Uint8Array.of(2));
    const clear = writer.clear();
    first.append(Uint8Array.of(3));
    first.close();
    const second = writer.acquire();
    second.append(Uint8Array.of(4));
    release.resolve();
    await clear;
    await writer.idle();
    const rows = await writer.snapshot();
    expect(rows.map(row => row.bytes[0])).toEqual([4]);
    expect(rows[0].durable).toBe(true);
    second.close();
  });

  it("suspends on quota failure, keeps recent bytes and allows retrying deletion", async () => {
    const db = memory();
    const writer = new TraceWriter(db);
    const lease = writer.acquire();
    const write = vi.spyOn(db, "append").mockRejectedValueOnce(new Error("quota"));
    lease.append(Uint8Array.of(12));
    await writer.idle();
    lease.append(Uint8Array.of(13));
    expect(writer.degraded).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect((await writer.snapshot()).map(row => row.bytes[0])).toEqual([12, 13]);
    vi.spyOn(db, "clear").mockRejectedValueOnce(new Error("cannot delete"));
    await expect(writer.clear()).rejects.toThrow("cannot delete");
    expect(writer.degraded).toBe(true);
    await writer.clear();
    expect(await writer.snapshot()).toEqual([]);
    expect(writer.degraded).toBe(false);
    lease.close();
  });

  it("reopens scoped IndexedDB, fences obsolete writers and isolates vaults", async () => {
    const scope = crypto.randomUUID();
    const db = new TraceDatabase(scope);
    const old = await db.generation();
    await db.append(old, { id: "one", bytes: Uint8Array.of(10) });
    db.close();
    const reload = new TraceDatabase(scope);
    expect((await reload.read()).chunks[0].bytes).toEqual(Uint8Array.of(10));
    const other = new TraceDatabase(crypto.randomUUID());
    expect((await other.read()).chunks).toEqual([]);
    const fresh = await reload.clear();
    await expect(db.append(old, { id: "old", bytes: Uint8Array.of(20) })).rejects.toThrow("cleared");
    await reload.append(fresh, { id: "two", bytes: Uint8Array.of(30) });
    expect((await reload.read()).chunks.map(row => row.id)).toEqual(["two"]);
    db.close();
    other.close();
    reload.close();
  });

  it("preserves a suspended tail when a failed generation read is followed by a successful snapshot", async () => {
    const db = memory();
    vi.spyOn(db, "generation").mockRejectedValueOnce(new Error("offline"));
    const writer = new TraceWriter(db);
    const lease = writer.acquire();
    lease.append(Uint8Array.of(10));
    await writer.idle();
    const saved = await writer.snapshot();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.durable).toBe(false);
    expect(lease.current()).toBe(true);
    expect(writer.degraded).toBe(true);
    lease.close();
  });

  it("excludes stale pending frames after another app clears the database", async () => {
    const scope = crypto.randomUUID();
    const db = new TraceDatabase(scope);
    const other = new TraceDatabase(scope);
    const first = new TraceWriter(db);
    const lease = first.acquire();
    lease.append(Uint8Array.of(9));
    await first.idle();
    await other.clear();
    lease.append(Uint8Array.of(10));
    await first.idle();
    expect(first.degraded).toBe(true);
    lease.close();
    expect(await first.snapshot()).toEqual([]);
    other.close();
  });

  it("shares pending writes across plugin reloads without loading previous history", async () => {
    const plugin = createTestPlugin();
    const read = vi.spyOn(TraceDatabase.prototype, "read");
    const writer = writerFor(plugin);
    const lease = writer.acquire();
    lease.append(Uint8Array.of(7));
    lease.close();
    const reloaded = writerFor(plugin);
    expect(reloaded).toBe(writer);
    await reloaded.idle();
    expect(read).not.toHaveBeenCalled();
    expect((await reloaded.snapshot())[0].bytes).toEqual(Uint8Array.of(7));
    await writer.clear();
    read.mockRestore();
  });
});
