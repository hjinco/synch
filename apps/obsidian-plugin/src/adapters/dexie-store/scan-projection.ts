import type { SyncDexieDatabase } from "./database";
import type { EntryRecord } from "./records";

// A page covers (after, last]. IndexedDB requires both compound-key fields.
// The numeric lower bound precedes every string, including the empty string.
export type PageKey = [last: string, after: string | 0];
export type Encoder = (rows: EntryRecord[]) => string;
export interface ScanPage {
  after: string | 0;
  last: string;
  count: number;
  // A string is a clean paired projection. For other records store only IDs,
  // so changes in progress always go through the original record decoder.
  parts: (string | string[])[];
  checksum: number;
}

// Bound both the number of calls to Wasm and the cost of reading exceptions.
// Dense pages are cheaper to read with a single range query.
const MAX_EXCEPTIONS = 64;
const PAIRED_PREFIX = '{"paired":[';

// Detect accidental damage to the projection, its boundaries and ID lists.
// Rust still validates each record independently of this check.
function mix(hash: number, text: string): number {
  hash = Math.imul(hash ^ text.length, 0x01000193);
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash;
}

function checksum(page: Omit<ScanPage, "checksum">): number {
  let hash = mix(0x811c9dc5, JSON.stringify([page.after, page.last, page.count]));
  for (const part of page.parts)
    hash = mix(hash, typeof part === "string" ? part : JSON.stringify(part));
  return hash;
}

// Separate likely exceptions cheaply. Only the shared encoder can decide
// whether the other rows qualify for the paired representation.
function groups(rows: EntryRecord[]): EntryRecord[][] {
  const result: EntryRecord[][] = [];
  let start = 0;
  let previous = false;
  let exceptions = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const exception =
      row.dirty ||
      row.pendingMutationId != null ||
      !row.localKnown ||
      !row.remoteKnown ||
      row.localDeleted ||
      row.remoteDeleted ||
      row.localPath !== row.remotePath ||
      row.localHash !== row.remoteHash ||
      row.localBlobId !== row.remoteBlobId;
    if (exception && ++exceptions > MAX_EXCEPTIONS) return [rows];
    if (i && previous !== exception) {
      result.push(rows.slice(start, i));
      start = i;
    }
    previous = exception;
  }
  if (!start) return [rows];
  result.push(rows.slice(start));
  return result;
}

export function project(
  rows: EntryRecord[],
  after: string | undefined,
  budget: number,
  encode: Encoder,
  visit: (json: string) => void,
): { page: ScanPage; length: number } | null {
  const parts: ScanPage["parts"] = [];
  let length = 0;
  let exceptions = 0;
  for (const group of groups(rows)) {
    const json = encode(group);
    visit(json);
    if (json.startsWith(PAIRED_PREFIX)) {
      parts.push(json);
      length += json.length;
    } else {
      exceptions += group.length;
      parts.push(
        group.map((row) => {
          length += row.entryId.length;
          return row.entryId;
        }),
      );
    }
  }
  if (exceptions > MAX_EXCEPTIONS || exceptions === rows.length || length > budget) return null;
  const page: Omit<ScanPage, "checksum"> = {
    after: after ?? 0,
    last: rows[rows.length - 1].entryId,
    count: rows.length,
    parts,
  };
  return { page: { ...page, checksum: checksum(page) }, length };
}

// Resolve every exception before delivering the first part. A missing row
// must fall back to the original range without replaying any callbacks.
export async function restore(
  entries: SyncDexieDatabase["entries"],
  page: ScanPage,
  [last, after]: PageKey,
  size: number,
  encode: Encoder,
): Promise<string[] | null> {
  if (
    page.last !== last ||
    page.after !== after ||
    !Number.isSafeInteger(page.count) ||
    page.count <= 0 ||
    page.count > size ||
    !Array.isArray(page.parts) ||
    !page.parts.length ||
    page.parts.length > MAX_EXCEPTIONS * 2 + 1
  )
    return null;
  const ids: string[] = [];
  for (const part of page.parts) {
    if (typeof part === "string") {
      if (!part.startsWith(PAIRED_PREFIX)) return null;
    } else {
      if (!Array.isArray(part) || !part.length || part.length + ids.length > MAX_EXCEPTIONS)
        return null;
      for (const id of part) {
        const lower = ids.length ? ids[ids.length - 1] : after;
        if (typeof id !== "string" || id > last || (lower !== 0 && id <= lower)) return null;
        ids.push(id);
      }
    }
  }
  if (page.checksum !== checksum(page)) return null;
  const originals = ids.length ? await entries.bulkGet(ids) : [];
  const result: string[] = [];
  let offset = 0;
  for (const part of page.parts) {
    if (typeof part === "string") {
      result.push(part);
    } else {
      const rows: EntryRecord[] = [];
      for (const id of part) {
        const row = originals[offset++];
        if (!row || row.entryId !== id) return null;
        rows.push(row);
      }
      result.push(encode(rows));
    }
  }
  return result;
}
