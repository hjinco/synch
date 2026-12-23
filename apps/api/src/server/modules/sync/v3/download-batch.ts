import { z } from "zod";
import {
  BLOCK_GET_BATCH,
  SyncCoordinatorApplicationError,
  type EntrySession,
  type VaultOperations,
} from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { parse } from "./headers";
import { jsonBody } from "./request";

const { maxItems, maxItemCipherBytes } = BLOCK_GET_BATCH;
const READ_TIMEOUT_MS = 30_000;
const WINDOW = (1024 * 1024) / maxItemCipherBytes;
const reference = z.strictObject({ rootId: uuid, entryId: uuid, revision: z.int().positive() });
const batch = z.strictObject({
  items: z.custom<unknown[]>((value) => Array.isArray(value) && value.length >= 2),
});
const references = z.array(reference);
type Reference = z.infer<typeof reference>;
type Downloads = VaultOperations["downloads"];

// SGB1 + u16 count, followed in completion order by one record per input.
// Big-endian u16 index, u16 error length, u32 ciphertext length, then
// either an ASCII error code or the exact ciphertext. Never emit a prefix.
const HEADER_BYTES = 8;
function record(index: number, size: number, error = "") {
  const bytes = Buffer.alloc(HEADER_BYTES + error.length + size);
  bytes.writeUInt16BE(index);
  bytes.writeUInt16BE(error.length, 2);
  bytes.writeUInt32BE(size, 4);
  if (error) bytes.write(error, HEADER_BYTES, "ascii");
  return bytes;
}

async function readFrame(
  downloads: Downloads,
  author: EntrySession,
  ref: Reference,
  index: number,
  signal: AbortSignal,
) {
  const { body, sizeBytes } = await downloads.get(
    author,
    { ...ref, objectId: ref.rootId },
    signal,
    { kind: "direct", maxBytes: maxItemCipherBytes },
  );
  const frame = record(index, sizeBytes);
  const reader = body.getReader();
  let offset = HEADER_BYTES;
  try {
    // The direct read verifies the length through EOF and releases its lease.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return frame;
      frame.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

async function readItem(
  downloads: Downloads,
  author: EntrySession,
  ref: Reference,
  index: number,
  request: AbortSignal,
) {
  const timeout = new AbortController();
  const signal = AbortSignal.any([request, timeout.signal]);
  const interrupted = Promise.withResolvers<never>();
  const cancel = () => interrupted.reject(new SyncCoordinatorApplicationError("storage_timeout"));
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => timeout.abort(), READ_TIMEOUT_MS);
  try {
    // The engine may need to finish lease cleanup after an open fails.
    // Stop awaiting it at the deadline without interrupting cleanup.
    const frame = await Promise.race([
      readFrame(downloads, author, ref, index, signal),
      interrupted.promise,
    ]);
    return { frame, retired: false };
  } catch (error) {
    const code =
      error instanceof SyncCoordinatorApplicationError ? error.code : "object_read_failed";
    // A provider can keep an open or cancellation pending after the
    // error reaches us. Don't recycle that slot for the rest of this response.
    const retired = code === "storage_timeout" || code === "size_mismatch";
    return { frame: record(index, 0, code), retired };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

export async function downloadBatch(request: Request, author: EntrySession, downloads: Downloads) {
  const input = await jsonBody(request, batch);
  if (input.items.length > maxItems) throw new SyncCoordinatorApplicationError("batch_too_large");
  const items = parse(references, input.items);
  downloads.requireAccess(author);
  const abort = new AbortController();
  const ready: { frame: Buffer; retired?: boolean }[] = [];
  let available = Promise.withResolvers<void>();
  let started = 0;
  let sent = 0;
  let window = WINDOW;

  function stop() {
    request.signal.removeEventListener("abort", cancel);
    abort.abort();
    ready.length = 0;
    available.resolve();
  }
  let output: ReadableStreamDefaultController<Uint8Array>;
  function cancel() {
    stop();
    output.error(new SyncCoordinatorApplicationError("read_cancelled"));
  }

  function startItem(index: number) {
    void readItem(downloads, author, items[index], index, abort.signal).then((item) => {
      if (abort.signal.aborted) return;
      ready.push(item);
      available.resolve();
    });
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
        request.signal.addEventListener("abort", cancel, { once: true });
        if (request.signal.aborted) return cancel();
        const header = Buffer.alloc(6);
        header.write("SGB1");
        header.writeUInt16BE(items.length, 4);
        controller.enqueue(header);
      },
      async pull(controller) {
        try {
          // Count both in-flight and completed records against the window.
          if (window === 0) ready.push({ frame: record(started++, 0, "not_attempted") });
          while (started < items.length && started - sent < window) startItem(started++);
          if (!ready.length) await available.promise;
          if (abort.signal.aborted) return;
          downloads.requireAccess(author);
          const item = ready.shift()!;
          if (item.retired) window--;
          controller.enqueue(item.frame);
          if (!ready.length) available = Promise.withResolvers<void>();
          if (++sent === items.length) {
            stop();
            controller.close();
          }
        } catch (error) {
          stop();
          throw error;
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "private, no-store",
    },
  });
}
