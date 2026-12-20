import { z } from "zod";
import {
  SyncCoordinatorApplicationError,
  type UploadObject,
  type UploadPlan,
} from "../../../engine";
import { uuid } from "../../../platform/uuid";
import { checksum } from "./fields";

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SyncCoordinatorApplicationError("invalid_request");
  return result.data;
}

export const decimal = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number)
  .pipe(z.int().nonnegative());

const planHeaders = z.strictObject({
  "entry-id": uuid,
  "mutation-id": uuid,
  "base-revision": decimal,
  "root-kind": z.enum(["block", "manifest"]),
  "root-id": uuid,
  "cipher-bytes": decimal,
  "cipher-sha256": checksum.optional(),
  "expected-members": decimal,
  "member-kind": z.enum(["block", "page"]).optional(),
  "reuse-root": z.enum(["true", "false"]),
});

const objectHeaders = z.strictObject({
  "object-kind": z.enum(["block", "page", "manifest"]),
  "cipher-bytes": decimal,
  "cipher-sha256": checksum,
});

function headers(request: Request) {
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of request.headers) {
    const name = key.toLowerCase();
    if (name.startsWith("x-synch-")) result[name.slice(8)] = value;
  }
  return result;
}

function plan(fields: z.infer<typeof planHeaders>, transferId: string): UploadPlan {
  return {
    transferId,
    entryId: fields["entry-id"],
    mutationId: fields["mutation-id"],
    baseRevision: fields["base-revision"],
    memberKind: fields["member-kind"] ?? null,
    reuseRoot: fields["reuse-root"] === "true",
    expectedMembers: fields["expected-members"],
    checksum: fields["cipher-sha256"],
    root: {
      kind: fields["root-kind"],
      blobId: fields["root-id"],
      sizeBytes: fields["cipher-bytes"],
    },
  };
}

export function uploadObject(
  request: Request,
  transferId: string,
  blobId: string,
  pageId?: string,
): UploadObject {
  const fields = parse(objectHeaders, headers(request));
  return {
    transferId,
    blobId,
    pageId,
    kind: fields["object-kind"],
    sizeBytes: fields["cipher-bytes"],
    checksum: fields["cipher-sha256"],
  };
}

export function uploadPlan(request: Request, transferId: string) {
  return plan(parse(planHeaders, headers(request)), transferId);
}
