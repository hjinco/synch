import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { SyncCoordinatorApplicationError } from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { decimal, parse } from "./headers";

// A cached upload_not_found could make a client start a second transfer.
export const transferBoundary: MiddlewareHandler = async (c, next) => {
  try {
    await next();
    c.header("Cache-Control", "private, no-store");
  } finally {
    const body = c.req.raw.body;
    if (body && !body.locked) void body.cancel().catch(() => {});
  }
};

function invalid(): never {
  throw new SyncCoordinatorApplicationError("invalid_request");
}

export function query<T>(request: Request, schema: z.ZodType<T>) {
  const parameters = new URL(request.url).searchParams;
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of parameters) {
    if (key in fields) invalid();
    fields[key] = value;
  }
  return parse(schema, fields);
}

export const cursor = z
  .string()
  .transform((text) => parse(z.tuple([uuid, uuid, decimal]), text.split(".")));

export function nextCursor(
  after:
    | ({ parentId: string; batch: number } & ({ transferId: string } | { rootId: string }))
    | null,
) {
  if (!after) return null;
  const scope = "transferId" in after ? after.transferId : after.rootId;
  return [scope, after.parentId, after.batch].join(".");
}

// Cloudflare and Bun may represent an empty PUT with an empty stream.
// Stop a chunked or misdeclared body at the boundary, before allocation.
export async function bounded(
  request: Request,
  maxBytes: number,
  signal = request.signal,
  overflow = "invalid_request",
) {
  const length = request.headers.get("content-length");
  const declared = length === null ? null : parse(decimal, length);
  if (declared !== null && declared > maxBytes) throw new SyncCoordinatorApplicationError(overflow);
  if (!request.body) return new Uint8Array();
  if (signal.aborted) invalid();
  const reader = request.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = await readBounded(reader, signal, maxBytes, overflow, declared);
    if (declared !== null && bytes.length !== declared) invalid();
    return bytes;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function readBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
  overflow: string,
  declared: number | null,
  prefix?: Uint8Array,
) {
  const limit = declared ?? maxBytes;
  let bytes = new Uint8Array();
  let offset = 0;
  function append(value: Uint8Array) {
    const end = offset + value.length;
    if (end > maxBytes) throw new SyncCoordinatorApplicationError(overflow);
    if (end > limit) invalid();
    // A slow or chunked request should only reserve space as bytes arrive.
    if (end > bytes.length) {
      const next = new Uint8Array(Math.min(limit, Math.max(end, bytes.length * 2)));
      next.set(bytes);
      bytes = next;
    }
    bytes.set(value, offset);
    offset = end;
  }
  if (prefix) append(prefix);
  for (;;) {
    const chunk = await reader.read();
    if (signal.aborted) invalid();
    if (chunk.done) return bytes.subarray(0, offset);
    append(chunk.value);
  }
}

export async function emptyBody(request: Request) {
  await bounded(request, 0);
}

export async function jsonBody<T>(request: Request, schema: z.ZodType<T>, maxBytes = 64 * 1024) {
  const bytes = await bounded(request, maxBytes);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    invalid();
  }
  return parse(schema, value);
}
