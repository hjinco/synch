import { z } from "zod";
import { CLIENT_KINDS, isStrictSemver } from "../../plugin-version";
import { MAX_COMMIT_MUTATIONS } from "../../../engine";
import { v3MutationSchema } from "../v3/mutation";
import { getObjectSchema, type PutBlockCommit } from "../v3/socket-files";
import { trimmedUuid } from "../../../platform/uuid";

const nonEmptyString = z.string().trim().min(1);

const nonNegativeInteger = z.number().int().min(0);
const positiveInteger = z.number().int().positive();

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

const contentBatch = z.array(v3MutationSchema).min(1).max(MAX_COMMIT_MUTATIONS);

const commitMutationsMessageSchema = z.strictObject({
  type: z.literal("commit_mutations"),
  requestId: nonEmptyString,
  mutations: contentBatch,
});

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

/** Single mutations are accepted by the internal RPC only. */
export type CommitMutationsMessage = z.infer<typeof commitMutationsMessageSchema>;
export type ListEntryStatesMessage = z.infer<typeof listEntryStatesMessageSchema>;
export type ListEntryVersionsMessage = z.infer<typeof listEntryVersionsMessageSchema>;
export type ListDeletedEntriesMessage = z.infer<typeof listDeletedEntriesMessageSchema>;
export type PurgeDeletedEntriesMessage = z.infer<typeof purgeDeletedEntriesMessageSchema>;
export type PresenceSelection = z.infer<typeof presenceSelectionSchema>;
export type ClientControlMessage = z.infer<typeof clientControlMessageSchema>;
export type ClientSocketMessage = ClientControlMessage | PutBlockCommit;

export const coordinatorWriteSchemas = {
  commitMutations: commitMutationsMessageSchema,
};
