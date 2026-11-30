import { z } from "zod";

const nonEmptyString = z.string().trim().min(1);

const nonNegativeInteger = z.number().int().min(0);
const positiveInteger = z.number().int().positive();

const commitMutationPayloadSchema = z
	.object({
		mutationId: nonEmptyString,
		entryId: nonEmptyString,
		op: z.enum(["upsert", "delete"]),
		baseRevision: nonNegativeInteger,
		blobId: nonEmptyString.nullable(),
		encryptedMetadata: nonEmptyString,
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

const helloMessageSchema = z.object({
	type: z.literal("hello"),
	requestId: nonEmptyString,
	lastKnownCursor: nonNegativeInteger,
});

const commitMutationsMessageSchema = z.object({
	type: z.literal("commit_mutations"),
	requestId: nonEmptyString,
	mutations: z.array(commitMutationPayloadSchema).min(1).max(100),
});

const entryStatePageCursorSchema = z.object({
	updatedSeq: nonNegativeInteger,
	entryId: nonEmptyString,
});

const listEntryStatesMessageSchema = z.object({
	type: z.literal("list_entry_states"),
	requestId: nonEmptyString,
	sinceCursor: nonNegativeInteger,
	targetCursor: nonNegativeInteger.nullable(),
	after: entryStatePageCursorSchema.nullable(),
	limit: positiveInteger,
	entryIds: z.array(nonEmptyString).min(1).max(100).optional(),
});

const entryVersionPageCursorSchema = z.object({
	capturedAt: nonNegativeInteger,
	versionId: nonEmptyString,
});

const deletedEntryPageCursorSchema = z.object({
	deletedAt: nonNegativeInteger,
	entryId: nonEmptyString,
});

const listEntryVersionsMessageSchema = z.object({
	type: z.literal("list_entry_versions"),
	requestId: nonEmptyString,
	entryId: nonEmptyString,
	before: entryVersionPageCursorSchema.nullable(),
	limit: positiveInteger,
});

const listDeletedEntriesMessageSchema = z.object({
	type: z.literal("list_deleted_entries"),
	requestId: nonEmptyString,
	before: deletedEntryPageCursorSchema.nullable(),
	limit: positiveInteger,
});

const restoreEntryVersionMessageSchema = z.object({
	type: z.literal("restore_entry_version"),
	requestId: nonEmptyString,
	entryId: nonEmptyString,
	versionId: nonEmptyString,
	baseRevision: nonNegativeInteger,
	op: z.enum(["upsert", "delete"]),
	blobId: nonEmptyString.nullable(),
	encryptedMetadata: nonEmptyString,
});

const restoreEntryVersionPayloadSchema = restoreEntryVersionMessageSchema.omit({
	type: true,
	requestId: true,
});

const restoreEntryVersionsMessageSchema = z.object({
	type: z.literal("restore_entry_versions"),
	requestId: nonEmptyString,
	restores: z.array(restoreEntryVersionPayloadSchema).min(1).max(100),
});

const purgeDeletedEntryPayloadSchema = z.object({
	entryId: nonEmptyString,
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
	entryIds: z.array(nonEmptyString).max(100),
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
	entryId: nonEmptyString,
	selection: presenceSelectionSchema,
});

const presenceClearMessageSchema = z.object({
	type: z.literal("presence_clear"),
});

export const clientControlMessageSchema = z.discriminatedUnion("type", [
	helloMessageSchema,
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
export type CommitMutationMessage = {
	type: "commit_mutation";
	requestId: string;
	mutation: CommitMutationPayload;
};
export type CommitMutationsMessage = z.infer<typeof commitMutationsMessageSchema>;
export type ListEntryStatesMessage = z.infer<typeof listEntryStatesMessageSchema>;
export type ListEntryVersionsMessage = z.infer<typeof listEntryVersionsMessageSchema>;
export type ListDeletedEntriesMessage = z.infer<typeof listDeletedEntriesMessageSchema>;
export type RestoreEntryVersionMessage = z.infer<typeof restoreEntryVersionMessageSchema>;
export type RestoreEntryVersionsMessage = z.infer<typeof restoreEntryVersionsMessageSchema>;
export type PurgeDeletedEntriesMessage = z.infer<typeof purgeDeletedEntriesMessageSchema>;
export type PresenceSelection = z.infer<typeof presenceSelectionSchema>;
export type ClientControlMessage = z.infer<typeof clientControlMessageSchema>;
