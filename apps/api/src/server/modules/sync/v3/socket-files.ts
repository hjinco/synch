import { z } from "zod";
import { BLOCK_OVERHEAD, type UploadPlan } from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { checksum } from "./fields";
import { v3MutationSchema } from "./mutation";

export const SOCKET_FILES = {
  maxCipherBytes: 256 * 1024 + BLOCK_OVERHEAD,
  maxInFlight: 32,
} as const;

// One opcode, an unsigned big-endian 16-bit JSON header length in bytes,
// that UTF-8 header and the exact ciphertext.
const PUT_BLOCK_COMMIT = 1;
const OBJECT_DATA = 2;
const PREFIX = 3;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const requestId = z.string().regex(/^[!-~]{1,128}$/);
const identity = { requestId, rootId: uuid, entryId: uuid };

export const getObjectSchema = z.strictObject({
  type: z.literal("get_object"),
  ...identity,
  revision: z.int().positive(),
});
export type GetObject = z.infer<typeof getObjectSchema>;

const put = z.strictObject({
  ...identity,
  transferId: uuid,
  mutationId: uuid,
  baseRevision: z.int().nonnegative(),
  encryptedMetadata: z.string(),
  sizeBytes: z.int().min(BLOCK_OVERHEAD),
  reuseRoot: z.boolean(),
  checksum: checksum.optional(),
});

type FileOperation = "put_block_commit" | "get_object";

export function fileFailure(
  operation: FileOperation,
  requestId: string,
  code: string,
  message: string,
) {
  const failure = { code, message, ...(code === "transfer_busy" ? { retryable: true } : {}) };
  return operation === "get_object"
    ? ({ type: "get_object_failed", requestId, ...failure } as const)
    : ({
        type: "put_block_commit_result",
        requestId,
        result: { status: "failed", ...failure },
      } as const);
}

export function invalidFileRequest(
  value: unknown,
  operation: FileOperation = "put_block_commit",
  code = "invalid_request",
) {
  const id = requestId.safeParse(
    value && typeof value === "object" && "requestId" in value ? value.requestId : null,
  );
  if (!id.success)
    return {
      type: "session_error" as const,
      code: "invalid_message",
      message: "invalid file message",
    };
  return fileFailure(operation, id.data, code, "invalid file request");
}

export function decodeBlockCommit(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < PREFIX || bytes[0] !== PUT_BLOCK_COMMIT) return invalidFileRequest(null);
  const offset = PREFIX + new DataView(buffer).getUint16(1);
  if (offset > bytes.length) return invalidFileRequest(null);
  let header: unknown;
  try {
    header = JSON.parse(decoder.decode(bytes.subarray(PREFIX, offset)));
  } catch {
    return invalidFileRequest(null);
  }
  const parsed = put.safeParse(header);
  if (!parsed.success) return invalidFileRequest(header);
  const {
    requestId,
    entryId,
    rootId,
    transferId,
    mutationId,
    baseRevision,
    sizeBytes,
    encryptedMetadata,
    reuseRoot,
    checksum,
  } = parsed.data;
  const body = bytes.subarray(offset);
  if (sizeBytes > SOCKET_FILES.maxCipherBytes || body.length > SOCKET_FILES.maxCipherBytes) {
    return invalidFileRequest(header, "put_block_commit", "file_too_large");
  }
  if (reuseRoot ? body.length !== 0 : !checksum || body.length !== sizeBytes)
    return invalidFileRequest(header);
  const ids = { entryId, transferId, mutationId, baseRevision };
  const mutation = v3MutationSchema.safeParse({
    ...ids,
    op: "upsert",
    contentRef: { rootKind: "block", rootId },
    encryptedMetadata,
  });
  if (!mutation.success) return invalidFileRequest(header);
  const plan: UploadPlan = {
    ...ids,
    root: { kind: "block", blobId: rootId, sizeBytes },
    checksum,
    memberKind: null,
    expectedMembers: 0,
    reuseRoot,
  };
  return { type: "put_block_commit" as const, requestId, plan, mutation: mutation.data, body };
}

export type PutBlockCommit = Extract<
  ReturnType<typeof decodeBlockCommit>,
  { type: "put_block_commit" }
>;

export async function encodeObjectData(
  request: GetObject,
  sizeBytes: number,
  body: ReadableStream<Uint8Array>,
) {
  const { requestId, rootId, entryId, revision } = request;
  const header = encoder.encode(
    JSON.stringify({ requestId, rootId, entryId, revision, sizeBytes }),
  );
  const frame = new Uint8Array(PREFIX + header.length + sizeBytes);
  frame[0] = OBJECT_DATA;
  new DataView(frame.buffer).setUint16(1, header.length);
  frame.set(header, PREFIX);
  let offset = PREFIX + header.length;
  // The engine verifies the size and EOF, holding the lease until then.
  const reader = body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      frame.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    if (offset !== frame.length) throw new Error("incomplete download");
    return frame.buffer;
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
