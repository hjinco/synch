import { z } from "zod";
import { snapshotV3Mutation } from "../../../engine";
import { uuid } from "../../../platform/uuid";

export const v3MutationSchema = z
  .strictObject({
    mutationId: uuid,
    entryId: uuid,
    op: z.enum(["upsert", "delete"]),
    baseRevision: z.int().nonnegative(),
    contentRef: z
      .strictObject({
        rootKind: z.enum(["whole", "block", "manifest"]),
        rootId: uuid,
      })
      .nullable(),
    transferId: uuid.optional(),
    versionId: uuid.optional(),
    encryptedMetadata: z.string(),
  })
  .transform((value, ctx) => {
    const snapshot = snapshotV3Mutation(value);
    if (snapshot) return snapshot;
    ctx.issues.push({ code: "custom", message: "Invalid input", input: value });
    return z.NEVER;
  });
