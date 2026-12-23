import { createHash } from "node:crypto";
import { SyncCoordinatorApplicationError } from "../../../server/engine";

const IDLE_MS = 30_000;

// Start the idle timer before the first pull, so a stalled storage provider
// cannot keep an incoming request open indefinitely.
export function ciphertextReader(body: ReadableStream<Uint8Array>, request?: AbortSignal) {
  const reader = body.getReader();
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => abort("storage_timeout"), IDLE_MS);
  const cancel = () => abort("upload_cancelled");
  request?.addEventListener("abort", cancel, { once: true });
  if (request?.aborted) cancel();

  function abort(code: string) {
    if (signal.aborted) return;
    controller.abort(new SyncCoordinatorApplicationError(code));
    void reader.cancel().catch(() => {});
  }

  function stopReading() {
    clearTimeout(timeout);
    request?.removeEventListener("abort", cancel);
  }

  // Withhold the last byte until EOF and the digest agree. A remote PUT also
  // waits for the coordinator to persist the write before sending that byte.
  async function* chunks(size: number, checksum: Uint8Array, beforeFinish?: () => Promise<void>) {
    const hash = createHash("sha256");
    let remaining = size;
    let tail: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value.length) continue;
      timeout.refresh();
      remaining -= value.length;
      if (remaining < 0) throw new SyncCoordinatorApplicationError("size_mismatch");
      // Own exactly the bytes we hash. Producers may reuse a chunk while
      // storage is still consuming it.
      const chunk = new Uint8Array(value);
      hash.update(chunk);
      if (remaining) {
        yield chunk;
      } else {
        tail = chunk[chunk.length - 1];
        if (chunk.length > 1) yield chunk.subarray(0, -1);
      }
    }
    if (tail === undefined) throw new SyncCoordinatorApplicationError("size_mismatch");
    if (!hash.digest().equals(checksum))
      throw new SyncCoordinatorApplicationError("checksum_mismatch");
    stopReading();
    await beforeFinish?.();
    signal.throwIfAborted();
    yield Uint8Array.of(tail);
  }

  function close() {
    stopReading();
    cancel();
    reader.releaseLock();
  }

  return { chunks, signal, abort, close };
}
