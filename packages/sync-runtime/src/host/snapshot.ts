import { hashBytes, type HashedBytes } from "../content/content";
import type {
  SnapshotChange,
  SnapshotTimestampChange,
  SyncDiagnostics,
} from "../diagnostics/types";
import { LocalFilesChangedError } from "../errors";
import type { FileSnapshot } from "./vault-ports";

export type SnapshotLog = Pick<SyncDiagnostics, "record">;
export type SnapshotRead = {
  path: string;
  stage: SnapshotChange["stage"];
  diagnostics?: SnapshotLog;
};

// Only this read failed. A stale listing, transaction or ownership check
// must still invalidate the entire plan.
export class SnapshotMismatch extends LocalFilesChangedError {
  constructor(
    readonly path: string,
    readonly check: SnapshotChange["check"],
  ) {
    super([path]);
    if (check === "read_limit") this.message = "File exceeds snapshot limit";
  }

  defer(retrying: boolean) {
    // Do not relist a missing file as a deletion, exceed the reservation,
    // or retry a content comparison that already required two reads.
    return (
      retrying ||
      this.check === "missing" ||
      this.check === "read_limit" ||
      this.check === "content"
    );
  }
}

export class DeferredSnapshotError extends Error {}

export function mismatch(
  read: SnapshotRead,
  details: Omit<SnapshotChange, "type" | "path" | "stage">,
): SnapshotMismatch {
  const { diagnostics, stage, path } = read;
  diagnostics?.record({ type: "file_snapshot_changed", stage, path, ...details });
  return new SnapshotMismatch(path, details.check);
}

function value(n: number | undefined) {
  return n === undefined ? "missing" : Number.isFinite(n) ? n : String(n);
}

type Timestamp = "mtime" | "ctime";

export function checkStat(
  read: SnapshotRead,
  check: "listing" | "after_read",
  before: FileSnapshot,
  after: FileSnapshot | null,
  recheck?: Timestamp,
) {
  if (!after) throw mismatch(read, { check: "missing", expectedSize: before.size });
  const size = before.size !== after.size;
  const mtime = before.mtime !== after.mtime;
  // A listing records only size and mtime. Compare ctime between live stats.
  const ctime = check === "after_read" && before.ctime !== after.ctime;
  if (!size && !mtime && !ctime) return after;

  // A stale listing has no bytes to compare. Between live reads only the
  // timestamp that triggered the recheck may keep changing.
  if (!size && check === "after_read") {
    if (ctime && !mtime && recheck !== "mtime") return after;
    if (
      mtime &&
      !ctime &&
      recheck !== "ctime" &&
      Number.isFinite(before.mtime) &&
      Number.isFinite(after.mtime)
    ) {
      return after;
    }
  }
  throw mismatch(read, {
    check,
    ...(size && { expectedSize: before.size, actualSize: value(after.size) }),
    ...(mtime && { expectedMtime: value(before.mtime), actualMtime: value(after.mtime) }),
    ...(ctime && { expectedCtime: value(before.ctime), actualCtime: value(after.ctime) }),
  });
}

export type HashSnapshot = (bytes: Uint8Array) => Promise<HashedBytes>;
export type SnapshotBytes = { bytes: Uint8Array; hash?: string };
export type SnapshotOptions<T extends SnapshotBytes> = {
  hash: HashSnapshot;
  consume?: (bytes: Uint8Array) => Promise<T>;
  maxBytes?: number;
};

export async function keepBytes(bytes: Uint8Array) {
  return { bytes };
}

function checkBytes(read: SnapshotRead, bytes: Uint8Array, size: number, maxBytes?: number) {
  if (bytes.length !== size)
    throw mismatch(read, {
      check: "byte_count",
      expectedSize: size,
      bytesRead: bytes.length,
    });
  if (maxBytes !== undefined && bytes.buffer.byteLength > maxBytes) {
    throw overLimit(read, maxBytes, { bufferBytes: bytes.buffer.byteLength });
  }
  return bytes;
}

// The first consumer can either return raw bytes or transfer them to a hash worker.
// Keep only the digest across reads so the same reservation covers both snapshots.
export async function withSnapshot<T extends SnapshotBytes = HashedBytes>(
  read: SnapshotRead,
  before: FileSnapshot,
  current: () => Promise<FileSnapshot | null>,
  readBytes: () => Promise<Uint8Array>,
  { hash, consume, maxBytes }: SnapshotOptions<T>,
): Promise<T | HashedBytes> {
  let expected: string;
  let recheck: Timestamp;
  let changed: SnapshotTimestampChange;
  {
    const bytes = checkBytes(read, await readBytes(), before.size, maxBytes);
    const first = await (consume ?? hash)(bytes);
    const after = checkStat(read, "after_read", before, await current());
    if (before.mtime !== after.mtime) {
      recheck = "mtime";
      changed = { expectedMtime: before.mtime, actualMtime: after.mtime };
    } else if (before.ctime !== after.ctime) {
      recheck = "ctime";
      changed = { expectedCtime: value(before.ctime), actualCtime: value(after.ctime) };
    } else {
      return first;
    }
    if (first.hash !== undefined) {
      expected = first.hash;
    } else {
      expected = (await hash(first.bytes)).hash;
      // Hashing raw bytes can yield. Check for growth before allocating again.
      checkStat(read, "after_read", before, await current(), recheck);
    }
  }

  // Some providers report a different timestamp on every stat. Re-read once.
  const second = await hash(checkBytes(read, await readBytes(), before.size, maxBytes));
  checkStat(read, "after_read", before, await current(), recheck);
  if (expected !== second.hash) throw mismatch(read, { check: "content", ...changed });
  read.diagnostics?.record({
    type: "file_snapshot_reverified",
    path: read.path,
    stage: read.stage,
    ...changed,
    hashMatched: true,
  });
  return second;
}

export function overLimit(
  read: SnapshotRead,
  limitBytes: number,
  actual: { bufferBytes: number } | { actualSize: number },
) {
  // JSON would otherwise turn a non-finite size from an adapter into null.
  const measured = "actualSize" in actual ? { actualSize: value(actual.actualSize) } : actual;
  return mismatch(read, { check: "read_limit", limitBytes, ...measured });
}

// Obsidian also verifies files outside the transfer queue during attachment recovery.
export function verifyFileSnapshot(
  path: string,
  before: FileSnapshot,
  current: () => Promise<FileSnapshot | null>,
  readBytes: () => Promise<Uint8Array>,
  mode: "hash" | "bytes",
  diagnostics?: SnapshotLog,
): Promise<SnapshotBytes> {
  const hash: HashSnapshot = async (bytes) => ({ bytes, hash: await hashBytes(bytes) });
  return withSnapshot(
    { path, stage: "attachment", diagnostics },
    { ...before },
    current,
    readBytes,
    {
      hash,
      consume: mode === "bytes" ? keepBytes : hash,
    },
  );
}
