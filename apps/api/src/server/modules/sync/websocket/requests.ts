import { z } from "zod";
import { CLIENT_KINDS, isStrictSemver } from "../../plugin-version";
import { metadataEnvelope, MAX_COMMIT_MUTATIONS, type V3Mutation } from "../../../engine";
import { v3MutationSchema } from "../v3/mutation";
import { getObjectSchema, type PutBlockCommit } from "../v3/socket-files";
import { trimmedUuid } from "../../../platform/uuid";

const nonEmptyString = z.string().trim().min(1);

const legacyMetadata = nonEmptyString.refine((value) => metadataEnvelope(value) === "legacy");

const nonNegativeInteger = z.number().int().min(0);
const positiveInteger = z.number().int().positive();

const commitMutationPayloadSchema = z
  .strictObject({
    mutationId: trimmedUuid,
    entryId: trimmedUuid,
    op: z.enum(["upsert", "delete"]),
    baseRevision: nonNegativeInteger,
    blobId: trimmedUuid.nullable(),
    encryptedMetadata: legacyMetadata,
  })
  .superRefine((mutation, ctx) => {
    if (mutation.op === "upsert" && mutation.blobId === null) {
      ctx.addIssue({
        code: "custom",
        path: ["blobId"],
        message: "upsert mutations must include a blobId",
      });
    }
    if (mutation.op === "delete" && mutation.blobId !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["blobId"],
        message: "delete mutations must not include a blobId",
      });
    }
  });

const reauthenticateMessageSchema = z.object({
  type: z.literal("reauthenticate"),
  requestId: nonEmptyString,
  token: nonEmptyString,
});

export const legacyHelloMessageSchema = z.strictObject({
  type: z.literal("hello"),
  requestId: nonEmptyString,
  lastKnownCursor: nonNegativeInteger,
});

const helloMessageSchema = z.object({
  ...legacyHelloMessageSchema.shape,
  clientType: z.enum(CLIENT_KINDS),
  clientVersion: z.string().refine(isStrictSemver),
});

const legacyBatch = z.array(commitMutationPayloadSchema).min(1).max(MAX_COMMIT_MUTATIONS);
const contentBatch = z.array(v3MutationSchema).min(1).max(MAX_COMMIT_MUTATIONS);

// Select one schema for the whole batch. A delete carries contentRef: null.
const commitMutationsMessageSchema = z.strictObject({
  type: z.literal("commit_mutations"),
  requestId: nonEmptyString,
  mutations: z.transform((input, ctx) => {
    const first: unknown = Array.isArray(input) ? input[0] : null;
    const schema =
      first && typeof first === "object" && "contentRef" in first ? contentBatch : legacyBatch;
    const result = schema.safeParse(input);
    if (result.success) return result.data;
    for (const { path, message } of result.error.issues) {
      ctx.issues.push({ code: "custom", path, message, input });
    }
    return z.NEVER;
  }),
});

export function usesContentRefs(
  mutations: CommitMutationsMessage["mutations"],
): mutations is V3Mutation[] {
  return "contentRef" in mutations[0]!;
}

const entryStatePageCursorSchema = z.object({
  updatedSeq: nonNegativeInteger,
  entryId: trimmedUuid,
});

const listEntryStatesMessageSchema = z.object({
  type: z.literal("list_entry_states"),
  requestId: nonEmptyString,
  sinceCursor: nonNegativeInteger,
  targetCursor: nonNegativeInteger.nullable(),
  after: entryStatePageCursorSchema.nullable(),
  limit: positiveInteger,
  entryIds: z.array(trimmedUuid).min(1).max(100).optional(),
});

const entryVersionPageCursorSchema = z.object({
  capturedAt: nonNegativeInteger,
  versionId: trimmedUuid,
});

const deletedEntryPageCursorSchema = z.object({
  deletedAt: nonNegativeInteger,
  entryId: trimmedUuid,
});

const listEntryVersionsMessageSchema = z.object({
  type: z.literal("list_entry_versions"),
  requestId: nonEmptyString,
  entryId: trimmedUuid,
  before: entryVersionPageCursorSchema.nullable(),
  limit: positiveInteger,
});

const listDeletedEntriesMessageSchema = z.object({
  type: z.literal("list_deleted_entries"),
  requestId: nonEmptyString,
  before: deletedEntryPageCursorSchema.nullable(),
  limit: positiveInteger,
});

const restoreEntryVersionMessageSchema = z.strictObject({
  type: z.literal("restore_entry_version"),
  requestId: nonEmptyString,
  entryId: trimmedUuid,
  versionId: trimmedUuid,
  baseRevision: nonNegativeInteger,
  op: z.enum(["upsert", "delete"]),
  blobId: trimmedUuid.nullable(),
  encryptedMetadata: legacyMetadata,
});

const restoreEntryVersionPayloadSchema = restoreEntryVersionMessageSchema.omit({
  type: true,
  requestId: true,
});

const restoreEntryVersionsMessageSchema = z.strictObject({
  type: z.literal("restore_entry_versions"),
  requestId: nonEmptyString,
  restores: z.array(restoreEntryVersionPayloadSchema).min(1).max(100),
});

const purgeDeletedEntryPayloadSchema = z.object({
  entryId: trimmedUuid,
  revision: nonNegativeInteger,
});

const purgeDeletedEntriesMessageSchema = z.object({
  type: z.literal("purge_deleted_entries"),
  requestId: nonEmptyString,
  entries: z.array(purgeDeletedEntryPayloadSchema).min(1).max(100),
});

const detachLocalVaultMessageSchema = z.object({
  type: z.literal("detach_local_vault"),
  requestId: nonEmptyString,
});

const heartbeatMessageSchema = z.object({
  type: z.literal("heartbeat"),
  requestId: nonEmptyString,
});

const watchStorageStatusMessageSchema = z.object({
  type: z.literal("watch_storage_status"),
});

const unwatchStorageStatusMessageSchema = z.object({
  type: z.literal("unwatch_storage_status"),
});

const watchPresenceMessageSchema = z.object({
  type: z.literal("watch_presence"),
  entryIds: z.array(trimmedUuid).max(100),
});

const unwatchPresenceMessageSchema = z.object({
  type: z.literal("unwatch_presence"),
});

const presencePositionSchema = z.object({
  line: nonNegativeInteger,
  ch: nonNegativeInteger,
});

const presenceSelectionSchema = z.object({
  anchor: presencePositionSchema,
  head: presencePositionSchema,
});

const presenceUpdateMessageSchema = z.object({
  type: z.literal("presence_update"),
  entryId: trimmedUuid,
  selection: presenceSelectionSchema,
});

const presenceClearMessageSchema = z.object({
  type: z.literal("presence_clear"),
});

export const clientControlMessageSchema = z.discriminatedUnion("type", [
  getObjectSchema,
  helloMessageSchema,
  reauthenticateMessageSchema,
  commitMutationsMessageSchema,
  listEntryStatesMessageSchema,
  listEntryVersionsMessageSchema,
  listDeletedEntriesMessageSchema,
  restoreEntryVersionMessageSchema,
  restoreEntryVersionsMessageSchema,
  purgeDeletedEntriesMessageSchema,
  detachLocalVaultMessageSchema,
  heartbeatMessageSchema,
  watchStorageStatusMessageSchema,
  unwatchStorageStatusMessageSchema,
  watchPresenceMessageSchema,
  unwatchPresenceMessageSchema,
  presenceUpdateMessageSchema,
  presenceClearMessageSchema,
]);

export type CommitMutationPayload = z.infer<typeof commitMutationPayloadSchema>;
/** Single mutations are accepted by the internal RPC only. */
export type CommitMutationsMessage = z.infer<typeof commitMutationsMessageSchema>;
export type ListEntryStatesMessage = z.infer<typeof listEntryStatesMessageSchema>;
export type ListEntryVersionsMessage = z.infer<typeof listEntryVersionsMessageSchema>;
export type ListDeletedEntriesMessage = z.infer<typeof listDeletedEntriesMessageSchema>;
/** @deprecated Use commit_mutations with a mutationId and versionId per restore. */
export type RestoreEntryVersionMessage = z.infer<typeof restoreEntryVersionMessageSchema>;
/** @deprecated Use commit_mutations with a mutationId and versionId per restore. */
export type RestoreEntryVersionsMessage = z.infer<typeof restoreEntryVersionsMessageSchema>;
export type PurgeDeletedEntriesMessage = z.infer<typeof purgeDeletedEntriesMessageSchema>;
export type PresenceSelection = z.infer<typeof presenceSelectionSchema>;
export type ClientControlMessage = z.infer<typeof clientControlMessageSchema>;
export type ClientSocketMessage = ClientControlMessage | PutBlockCommit;

export const coordinatorWriteSchemas = {
  commitMutations: commitMutationsMessageSchema,
  restoreEntryVersion: restoreEntryVersionMessageSchema,
  restoreEntryVersions: restoreEntryVersionsMessageSchema,
};
