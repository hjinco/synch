import { BLOCK_OVERHEAD, BLOCK_PUT_BATCH, SyncCoordinatorApplicationError } from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { decimal } from "./headers";

const HEADER_BYTES = 6;
const DESCRIPTOR_BYTES = 108;
const MAX_FRAME_BYTES =
  HEADER_BYTES + BLOCK_PUT_BATCH.maxItems * (DESCRIPTOR_BYTES + BLOCK_PUT_BATCH.maxItemCipherBytes);

function requireFrame(condition: unknown, code = "invalid_batch"): asserts condition {
  if (!condition) throw new SyncCoordinatorApplicationError(code);
}

// All descriptors precede the ciphertexts. Validate the entire table before
// admitting any transfer, even when the body is delivered one byte at a time.
function descriptors(frame: Buffer, count: number) {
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
    requireFrame(sizeBytes <= BLOCK_PUT_BATCH.maxItemCipherBytes, "batch_too_large");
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
  return { take, close };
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
    requireFrame(Buffer.from(await reader.take(4)).toString("latin1") === "SBT2");
    const count = Buffer.from(await reader.take(2)).readUInt16BE();
    requireFrame(count >= 2);
    requireFrame(count <= BLOCK_PUT_BATCH.maxItems, "batch_too_large");
    const tableSize = count * DESCRIPTOR_BYTES;
    requireFrame(
      declared === undefined || declared >= HEADER_BYTES + tableSize + count * BLOCK_OVERHEAD,
    );
    requireFrame(
      declared === undefined ||
        declared <= HEADER_BYTES + tableSize + count * BLOCK_PUT_BATCH.maxItemCipherBytes,
      "batch_too_large",
    );
    const table = await reader.take(tableSize);
    const plans = descriptors(Buffer.from(table.buffer, table.byteOffset, tableSize), count);
    const size = tableSize + plans.reduce((sum, p) => sum + p.root.sizeBytes, 0);
    requireFrame(declared === undefined || declared === HEADER_BYTES + size);
    let next = 0;
    return {
      plans,
      async read(transferId: string) {
        const i = next++;
        requireFrame(plans[i]?.transferId === transferId);
        const plan = plans[i];
        const bytes = await reader.take(plan.root.sizeBytes, i === count - 1);
        return { plan, bytes };
      },
    };
  } catch (error) {
    reader.close();
    throw error;
  }
}
