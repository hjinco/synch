import Dexie from "dexie/dist/dexie.mjs";
import type { EntryWrites } from "@synch/sync-runtime/store";
import { METADATA_ID, PROGRESS_SNAPSHOT_VERSION, type SyncDexieDatabase } from "./database";
import type { EntryRecord } from "./records";
import { project, restore, type Encoder, type PageKey, type ScanPage } from "./scan-projection";

// Bound the extra memory for a cold scan. Further scans fill remaining holes.
const MAX_FILL_CHARS = 4 * 1024 * 1024;
// Keep the request count bounded even when applying a large reconciliation plan.
const MAX_PAGE_LOOKUPS = 4;

type PageCache = SyncDexieDatabase["scanPages"];

async function nearbyPages(cache: PageCache, id: string): Promise<PageKey[]> {
  // [last, after] orders the first possible match at or above this key.
  const start: PageKey = [id, 0];
  const ahead = await cache.where(":id").aboveOrEqual(start).limit(2).primaryKeys();
  const page = ahead[0];
  if (!page || (page[1] !== 0 && page[1] >= id)) return [];
  // Removing a page can hide an overlap with either neighbor. Check both
  // before deleting it, but skip the backward lookup for holes in the cache.
  const prior = await cache.where(":id").below(start).reverse().limit(1).primaryKeys();
  return prior.concat(ahead);
}

// Search and reuse require non-overlapping ranges. A broken key could
// otherwise mask the page that an edit should invalidate.
async function pageRanges(cache: PageCache, id?: string): Promise<PageKey[]> {
  const ranges = id === undefined
    ? await cache.toCollection().primaryKeys()
    : await nearbyPages(cache, id);
  let prior: string | undefined;
  for (const [last, after] of ranges) {
    if (typeof last !== "string" || (after !== 0 && (typeof after !== "string" || after >= last)) ||
        (prior !== undefined && (after === 0 || after < prior))) {
      await cache.clear();
      return [];
    }
    prior = last;
  }
  return ranges;
}

/** Repeated writes into a hole must leave its neighbors intact. */
export async function invalidatePages(cache: PageCache, writes: EntryWrites): Promise<void> {
  const ids = new Set(writes.remove);
  for (const row of writes.put) ids.add(row.entryId);
  if (!ids.size) return;
  // Independent lookups of the same page return distinct key arrays.
  const drop = new Map<string, PageKey>();
  const invalidate = (id: string, ranges: PageKey[]) => {
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (ranges[mid][0] < id) lo = mid + 1;
      else hi = mid;
    }
    const range = ranges[lo];
    if (range && (range[1] === 0 || range[1] < id)) drop.set(range[0], range);
  };
  if (ids.size <= MAX_PAGE_LOOKUPS) {
    await Promise.all(Array.from(ids, async id => invalidate(id, await pageRanges(cache, id))));
  } else {
    const ranges = await pageRanges(cache);
    if (!ranges.length) return;
    for (const id of ids) invalidate(id, ranges);
  }
  if (drop.size) await cache.bulkDelete([...drop.values()]);
}

interface Cursor {
  after?: string;
  seen: number;
  total: number;
}

function incomplete(): Error {
  return new Error("Incomplete sync entry snapshot.");
}

async function readRange(
  entries: SyncDexieDatabase["entries"], size: number, cursor: Cursor,
  visit: (rows: EntryRecord[], after?: string) => void, through?: string,
): Promise<void> {
  const range = () => {
    const { after } = cursor;
    if (after === undefined) {
      return through === undefined ? entries.toCollection() : entries.where(":id").belowOrEqual(through);
    }
    if (through === undefined) return entries.where(":id").above(after);
    return entries.where(":id").between(after, through, false, true);
  };
  const read = () => range().limit(size).toArray();
  let rows = await read();
  while (rows.length) {
    const last = rows[rows.length - 1].entryId;
    const previous = cursor.after;
    cursor.seen += rows.length;
    if (cursor.seen > cursor.total || typeof last !== "string" || (previous !== undefined && last <= previous)) {
      throw incomplete();
    }
    cursor.after = last;
    // Let IndexedDB fetch one page while Wasm decodes the current one.
    const next = cursor.seen < cursor.total && rows.length === size && last !== through ? read() : null;
    try {
      visit(rows, previous);
    } catch (error) {
      // The failed visitor aborts the transaction, including this read.
      void next?.catch(() => undefined);
      throw error;
    }
    if (!next) break;
    rows = await next;
  }
}

export async function visitEntries(
  db: SyncDexieDatabase, size: number, visit: (rows: EntryRecord[], total: number) => void,
): Promise<void> {
  await db.transaction("r", db.entries, async () => {
    const total = await db.entries.count();
    if (!total) return visit([], 0);
    const cursor = { seen: 0, total };
    await readRange(db.entries, size, cursor, rows => visit(rows, total));
    if (cursor.seen !== total) throw incomplete();
  });
}

function quotaExceeded(error: unknown): boolean {
  if (error instanceof Dexie.BulkError) {
    return error.failures.length > 0 && error.failures.every(failure => failure.name === "QuotaExceededError");
  }
  return error instanceof Error && error.name === "QuotaExceededError";
}

export async function scanPages(
  db: SyncDexieDatabase, size: number,
  encode: Encoder,
  visit: (json: string, total: number) => void,
): Promise<void> {
  const { entries, metadata, scanPages: cache } = db;
  let saving = false;
  try {
    await db.transaction("rw", entries, metadata, cache, async tx => {
      const [total, saved, keys] = await Promise.all([
        entries.count(), metadata.get(METADATA_ID), pageRanges(cache),
      ]);
      // Check inside this transaction. A legacy instance may have reopened
      // the database and written entries since this store initialized.
      const enabled = total >= size && saved?.progressSnapshotVersion === PROGRESS_SNAPSHOT_VERSION &&
        !tx.idbtrans.objectStore("entries").indexNames.contains("pendingStatus");
      if (!enabled && keys.length) await cache.clear();
      if (total === 0) return visit("[]", 0);
      const cursor: Cursor = { seen: 0, total };
      const drop: PageKey[] = [];
      const fills: ScanPage[] = [];
      let budget = MAX_FILL_CHARS;
      const send = (json: string) => visit(json, total);
      const live = (rows: EntryRecord[], after?: string) => {
        if (!enabled || rows.length < size / 2) return send(encode(rows));
        const fill = project(rows, after, budget, encode, send);
        if (fill) {
          budget -= fill.length;
          fills.push(fill.page);
        }
      };
      for (const key of enabled ? keys : []) {
        const page = await cache.get(key);
        const parts = page && await restore(entries, page, key, size, encode);
        if (!page || !parts) {
          drop.push(key);
          continue;
        }
        if (page.after !== 0 && page.after !== cursor.after) {
          await readRange(entries, size, cursor, live, page.after);
        }
        cursor.seen += page.count;
        if (cursor.seen > total) throw incomplete();
        parts.forEach(send);
        cursor.after = page.last;
      }
      if (cursor.seen < total) await readRange(entries, size, cursor, live);
      if (cursor.seen !== total) throw incomplete();
      // Keep fills atomic with reads. A concurrent writer must not invalidate
      // a range before we publish it. A quota error can only discard the cache.
      saving = true;
      if (drop.length) await cache.bulkDelete(drop);
      if (fills.length) await cache.bulkPut(fills);
    });
  } catch (error) {
    if (!saving || !quotaExceeded(error)) throw error;
  }
}
