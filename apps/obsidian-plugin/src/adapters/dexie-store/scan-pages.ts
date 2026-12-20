import Dexie from "dexie/dist/dexie.mjs";
import type { EntryWrites } from "@synch/sync-runtime/store";
import { METADATA_ID, PROGRESS_SNAPSHOT_VERSION, type SyncDexieDatabase } from "./database";
import type { EntryRecord } from "./records";

// A page covers the primary-key range (after, last]. Holes are read from
// entries in the same snapshot. Only complete, clean paired rows are cached.
// IndexedDB excludes missing fields from compound keys. A numeric lower
// bound sorts before every string, including the empty string.
export type PageKey = [last: string, after: string | 0];
export interface ScanPage {
  after: string | 0;
  last: string;
  count: number;
  json: string;
  checksum: number;
}

// Bound the extra memory for a cold scan. Further scans fill remaining holes.
const MAX_FILL_CHARS = 4 * 1024 * 1024;
const PAIRED_PREFIX = '{"paired":[';

// Detect accidental damage to the derived projection or its range. This is
// separate from content authentication and Rust's validation of each record.
function checksum(page: Omit<ScanPage, "checksum">): number {
  let hash = 0x811c9dc5;
  for (const text of [JSON.stringify([page.after, page.last, page.count]), page.json]) {
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return hash;
}

// Search and reuse require non-overlapping ranges. A broken key could
// otherwise mask the page that an edit should invalidate.
export async function pageRanges(cache: SyncDexieDatabase["scanPages"]): Promise<PageKey[]> {
  const ranges = await cache.toCollection().primaryKeys();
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

function valid(page: ScanPage | undefined, [last, after]: PageKey, size: number): page is ScanPage {
  return !!page && page.last === last && page.after === after &&
    Number.isSafeInteger(page.count) && page.count > 0 && page.count <= size &&
    typeof page.json === "string" && page.json.startsWith(PAIRED_PREFIX) && page.checksum === checksum(page);
}

/** Repeated writes into a hole must leave its neighbors intact. */
export async function invalidatePages(
  cache: SyncDexieDatabase["scanPages"], ranges: PageKey[], writes: EntryWrites,
): Promise<void> {
  if (!ranges.length) return;
  const drop = new Set<PageKey>();
  const invalidate = (id: string) => {
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (ranges[mid][0] < id) lo = mid + 1;
      else hi = mid;
    }
    const range = ranges[lo];
    if (range && (range[1] === 0 || range[1] < id)) drop.add(range);
  };
  writes.remove.forEach(invalidate);
  for (const row of writes.put) invalidate(row.entryId);
  if (drop.size) await cache.bulkDelete([...drop]);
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
  encode: (rows: EntryRecord[]) => string,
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
      const live = (rows: EntryRecord[], after?: string) => {
        const json = encode(rows);
        visit(json, total);
        if (enabled && rows.length >= size / 2 && json.length <= budget && json.startsWith(PAIRED_PREFIX)) {
          budget -= json.length;
          const page: Omit<ScanPage, "checksum"> = {
            after: after ?? 0, last: rows[rows.length - 1].entryId, count: rows.length, json,
          };
          fills.push({ ...page, checksum: checksum(page) });
        }
      };
      for (const key of enabled ? keys : []) {
        const page = await cache.get(key);
        if (!valid(page, key, size)) {
          drop.push(key);
          continue;
        }
        if (page.after !== 0 && page.after !== cursor.after) {
          await readRange(entries, size, cursor, live, page.after);
        }
        cursor.seen += page.count;
        if (cursor.seen > total) throw incomplete();
        visit(page.json, total);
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
