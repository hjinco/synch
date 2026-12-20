import { sameBytes } from "../digest";
import type { CiphertextStorage, StreamingUpload } from "../ports/blob-objects";
import type { EngineRuntime, ScheduleTimer } from "../ports/runtime";
import type { PendingWrite } from "../ports/v3-object-store";
import { check } from "../errors";

type Expected = Pick<PendingWrite, "sizeBytes" | "checksum">;
export type WriteOutcome = "stored" | "absent" | "mismatch" | "unknown";

// Bound both time to headers and time reading the body. Some providers
// cannot abort a pending GET, so also stop awaiting it at the deadline.
export async function withStorageDeadline<T>(
  schedule: ScheduleTimer,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const timeout = Promise.withResolvers<never>();
  const clear = schedule(() => {
    timeout.reject(new Error("Storage probe timed out"));
    controller.abort();
  }, timeoutMs);
  try {
    return await Promise.race([operation(controller.signal), timeout.promise]);
  } finally {
    clear();
  }
}

async function readExact(
  body: ReadableStream<Uint8Array>,
  size: number,
  consume: (bytes: Uint8Array, offset: number) => void,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return false;
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return offset === size;
      if (value.length > size - offset) {
        cancel();
        return false;
      }
      consume(value, offset);
      offset += value.length;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function matches(bytes: Uint8Array<ArrayBuffer>, checksum: Uint8Array) {
  return sameBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), checksum);
}

// Backends without a guaranteed checksum check must receive verified bytes.
// Own only the item bytes so an outstanding PUT cannot pin the entire frame.
export class VerifiedBlock {
  private constructor(
    private readonly bytes: Uint8Array<ArrayBuffer>,
    private readonly checksum: Uint8Array,
  ) {}

  static async from(body: Uint8Array, expected: Expected) {
    check(body.length === expected.sizeBytes, "size_mismatch");
    const bytes = new Uint8Array(body);
    const checksum = new Uint8Array(expected.checksum);
    check(await matches(bytes, checksum), "checksum_mismatch");
    return new VerifiedBlock(bytes, checksum);
  }

  read(expected: Expected) {
    check(
      this.bytes.length === expected.sizeBytes && sameBytes(this.checksum, expected.checksum),
      "invalid_object",
    );
    return this.bytes;
  }
}

export type DeferredBlock = Pick<StreamingUpload, "put"> & { verifyWithoutPut(): Promise<void> };
export type BufferedBlock = Uint8Array | DeferredBlock;

function storageBlock(
  storage: CiphertextStorage,
  body: Uint8Array,
  expected: Expected,
): DeferredBlock {
  check(body.length === expected.sizeBytes, "size_mismatch");
  const bytes = new Uint8Array(body);
  const digest = new Uint8Array(expected.checksum);
  return {
    put: (key, _, checksum) => storage.putCiphertext(key, bytes, new Uint8Array(checksum)),
    async verifyWithoutPut() {
      check(await matches(bytes, digest), "checksum_mismatch");
    },
  };
}

export async function withBufferedBlock<T>(
  storage: CiphertextStorage,
  body: BufferedBlock,
  expected: Expected,
  stage: (source: VerifiedBlock | StreamingUpload) => Promise<T>,
) {
  if (body instanceof Uint8Array && !storage.verifiesPutChecksum)
    return stage(await VerifiedBlock.from(body, expected));
  const source = body instanceof Uint8Array ? storageBlock(storage, body, expected) : body;
  // A sealed transfer, pending write or receipt may skip PUT altogether.
  // Only those requests still need a local check before acknowledgment.
  let dispatched = false;
  const result = await stage({
    put(...args) {
      dispatched = true;
      return source.put(...args);
    },
  });
  if (!dispatched) await source.verifyWithoutPut();
  return result;
}

export type { StreamingUpload } from "../ports/blob-objects";
export type UploadBody = ReadableStream<Uint8Array> | VerifiedBlock | StreamingUpload;

async function verifiedBody(
  body: Exclude<UploadBody, StreamingUpload>,
  expected: Expected,
  signal?: AbortSignal,
) {
  if (body instanceof VerifiedBlock) return body.read(expected);
  const bytes = new Uint8Array(expected.sizeBytes);
  const complete = await readExact(
    body,
    bytes.length,
    (chunk, offset) => bytes.set(chunk, offset),
    signal,
  );
  check(!signal?.aborted, "upload_cancelled");
  check(complete, "size_mismatch");
  check(await matches(bytes, expected.checksum), "checksum_mismatch");
  return bytes;
}

export type UploadSource = Uint8Array<ArrayBuffer> | StreamingUpload;

export async function withPreparedUpload<T>(
  storage: CiphertextStorage,
  target: string,
  body: UploadBody,
  expected: Expected,
  signal: AbortSignal | undefined,
  write: (source: UploadSource) => Promise<T>,
) {
  const local = "getReader" in body ? storage.openCiphertext?.(body, signal) : undefined;
  try {
    const source = local ?? ("put" in body ? body : await verifiedBody(body, expected, signal));
    if ("put" in source && source.prepare)
      await source.prepare(target, expected.sizeBytes, expected.checksum);
    check(!signal?.aborted, "upload_cancelled");
    return await write(source);
  } finally {
    await local?.close();
  }
}

// A failed GET or an interrupted stream says nothing about the stored bytes.
// A remote 404 can race a single outstanding PUT even after a restart.
export async function probeCiphertext(
  storage: CiphertextStorage,
  hash: ReturnType<EngineRuntime["createSha256"]>,
  key: string,
  expected: Expected,
  signal: AbortSignal,
): Promise<WriteOutcome> {
  const body = await storage.download(key, signal);
  if (signal.aborted) {
    void body?.cancel().catch(() => {});
    return "unknown";
  }
  if (!body) return storage.authoritativeAbsence ? "absent" : "unknown";
  const complete = await readExact(body, expected.sizeBytes, (chunk) => hash.update(chunk), signal);
  if (signal.aborted) return "unknown";
  if (!complete || !sameBytes(hash.digest(), expected.checksum)) return "mismatch";
  await storage.ensureDurable?.(key);
  return "stored";
}
