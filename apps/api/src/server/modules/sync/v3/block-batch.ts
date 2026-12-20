import { BLOCK_OVERHEAD, BLOCK_PUT_BATCH, SyncCoordinatorApplicationError } from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { readBounded } from "./request";
import { decimal } from "./headers";

const HEADER_BYTES = 6;
const DESCRIPTOR_BYTES = 108;
const MAX_FRAME_BYTES =
  HEADER_BYTES + BLOCK_PUT_BATCH.maxItems * (DESCRIPTOR_BYTES + BLOCK_PUT_BATCH.maxItemCipherBytes);

const LEGACY = { maxItems: 32, maxItemCipherBytes: 65568, maxBodyBytes: 1048576 };
type Limits = { maxItems: number; maxItemCipherBytes: number };

function requireFrame(condition: unknown, code = "invalid_batch"): asserts condition {
  if (!condition) throw new SyncCoordinatorApplicationError(code);
}

// All descriptors precede the ciphertexts. Validate the entire table before
// admitting any transfer, even when the body is delivered one byte at a time.
function descriptors(frame: Buffer, count: number, limits: Limits) {
  const columns = Array.from({ length: 4 }, () => new Set<string>());
  function id(start: number, column: number) {
    const at = start + column * 16;
    const hex = frame.toString("hex", at, at + 16);
    const value = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
    requireFrame(uuid.safeParse(value).success && !columns[column].has(value));
    columns[column].add(value);
    return value;
  }

  return Array.from({ length: count }, (_, i) => {
    const start = i * DESCRIPTOR_BYTES;
    const baseRevision = Number(frame.readBigUInt64BE(start + 64));
    const sizeBytes = frame.readUInt32BE(start + 72);
    requireFrame(Number.isSafeInteger(baseRevision) && sizeBytes >= BLOCK_OVERHEAD);
    requireFrame(sizeBytes <= limits.maxItemCipherBytes, "batch_too_large");
    return {
      transferId: id(start, 0),
      mutationId: id(start, 1),
      entryId: id(start, 2),
      baseRevision,
      root: { kind: "block" as const, blobId: id(start, 3), sizeBytes },
      memberKind: null,
      expectedMembers: 0,
      reuseRoot: false,
      checksum: new Uint8Array(frame.subarray(start + 76, start + DESCRIPTOR_BYTES)),
    };
  });
}

function frameReader(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  let rest: Uint8Array = new Uint8Array();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
    rest = new Uint8Array();
  }
  signal.addEventListener("abort", close, { once: true });

  async function take(length: number, last = false) {
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length || last) {
      if (!rest.length) {
        const chunk = await reader.read();
        requireFrame(!closed, "upload_cancelled");
        if (chunk.done) {
          requireFrame(offset === length);
          close();
          break;
        }
        rest = chunk.value;
        if (!rest.length) continue;
      }
      requireFrame(offset < length);
      const size = Math.min(rest.length, length - offset);
      bytes.set(rest.subarray(0, size), offset);
      offset += size;
      rest = rest.subarray(size);
    }
    return bytes;
  }
  // Legacy requests validate EOF before the first reservation. Read at
  // most the original frame limit, including for a misdeclared length.
  async function legacyBody(declared?: number) {
    const remaining = declared === undefined ? null : declared - HEADER_BYTES;
    const bytes = await readBounded(
      reader,
      signal,
      LEGACY.maxBodyBytes - HEADER_BYTES,
      "batch_too_large",
      remaining,
      rest,
    );
    close();
    return bytes;
  }
  return { take, close, legacyBody };
}

export async function readBlockBatch(request: Request, signal: AbortSignal) {
  const { headers } = request;
  requireFrame(headers.get("content-type")?.toLowerCase() === "application/octet-stream");
  requireFrame((headers.get("content-encoding") ?? "identity").toLowerCase() === "identity");
  for (const [key] of headers) requireFrame(!key.toLowerCase().startsWith("x-synch-"));
  const length = headers.get("content-length");
  const declared = length === null ? undefined : decimal.safeParse(length).data;
  requireFrame(length === null || declared !== undefined);
  requireFrame((declared ?? 0) <= MAX_FRAME_BYTES, "batch_too_large");
  requireFrame(declared === undefined || declared >= HEADER_BYTES);
  requireFrame(request.body && !signal.aborted);
  const reader = frameReader(request.body, signal);
  try {
    const magic = Buffer.from(await reader.take(4)).toString("latin1");
    if (magic !== "SBT2") requireFrame((declared ?? 0) <= LEGACY.maxBodyBytes, "batch_too_large");
    const count = Buffer.from(await reader.take(2)).readUInt16BE();
    if (magic !== "SBT1" && magic !== "SBT2") {
      // Preserve the legacy size error for oversized, unrecognized frames.
      if (declared === undefined) await reader.legacyBody();
      throw new SyncCoordinatorApplicationError("invalid_batch");
    }
    const limits = magic === "SBT1" ? LEGACY : BLOCK_PUT_BATCH;
    requireFrame(count >= 2);
    requireFrame(count <= limits.maxItems, "batch_too_large");
    const tableSize = count * DESCRIPTOR_BYTES;
    requireFrame(
      declared === undefined || declared >= HEADER_BYTES + tableSize + count * BLOCK_OVERHEAD,
    );
    requireFrame(
      declared === undefined ||
        declared <= HEADER_BYTES + tableSize + count * limits.maxItemCipherBytes,
      "batch_too_large",
    );
    const legacy = magic === "SBT1" ? await reader.legacyBody(declared) : undefined;
    const table = legacy ?? (await reader.take(tableSize));
    requireFrame(table.length >= tableSize);
    const plans = descriptors(
      Buffer.from(table.buffer, table.byteOffset, tableSize),
      count,
      limits,
    );
    const size = tableSize + plans.reduce((sum, p) => sum + p.root.sizeBytes, 0);
    if (legacy) requireFrame(size === legacy.length);
    requireFrame(declared === undefined || declared === HEADER_BYTES + size);
    let offset = tableSize;
    let next = 0;
    return {
      plans,
      async read(transferId: string) {
        const i = next++;
        requireFrame(plans[i]?.transferId === transferId);
        const plan = plans[i];
        const length = plan.root.sizeBytes;
        const bytes = legacy
          ? legacy.subarray(offset, offset + length)
          : await reader.take(length, i === count - 1);
        offset += length;
        return { plan, bytes };
      },
    };
  } catch (error) {
    reader.close();
    if (error instanceof SyncCoordinatorApplicationError && error.code === "invalid_request") {
      throw new SyncCoordinatorApplicationError("invalid_batch");
    }
    throw error;
  }
}
