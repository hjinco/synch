import { z } from "zod";
import { MAX_BATCH_CHILDREN } from "../../../engine";
import { uuid } from "../../../platform/uuid";

export const checksum = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((text) =>
    Uint8Array.from({ length: 32 }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)),
  );

const child = z.strictObject({
  blobId: uuid,
  kind: z.enum(["block", "page"]),
  sizeBytes: z.int().positive(),
  intent: z.enum(["new", "reuse"]),
  pageMembers: z.int().positive().optional(),
});

// Reject oversized declarations before running a schema for every element.
export const children = z
  .custom<unknown[]>(
    (value) => Array.isArray(value) && value.length >= 1 && value.length <= MAX_BATCH_CHILDREN,
  )
  .pipe(z.array(child));
