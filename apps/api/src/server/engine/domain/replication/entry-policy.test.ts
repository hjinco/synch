import { describe, expect, it } from "vitest";

import {
	decideDeletedEntryPurge,
	decideNewEntryMutation,
	resolveMutationRevision,
	isRestorePayloadCompatible,
} from "./entry-policy";

describe("entry policy", () => {
	const facts = {
		current: { entryId: "e", revision: 2, blobId: "old", encryptedMetadata: "previous", deleted: false, updatedSeq: 5, lastMutationId: "prior" },
		mutation: { entryId: "e", mutationId: "m", baseRevision: 2, op: "upsert", blobId: "blob", encryptedMetadata: "next" },
		blob: "available", cursor: 8, author: { vaultId: "v", userId: "u", localVaultId: "l" },
		now: 700_000, versionExpiresAt: 800_000, forcedHistoryBefore: null,
	} satisfies Parameters<typeof decideNewEntryMutation>[0];

	it("resolves duplicates, replay and revision conflicts before checking blob availability", () => {
		const retry = { ...facts.mutation, mutationId: "prior", baseRevision: 0 };
		expect(resolveMutationRevision(retry, facts.current, true)).toMatchObject({ code: "duplicate_mutation_id" });
		expect(resolveMutationRevision(retry, facts.current, false)).toMatchObject({ status: "replayed", result: { cursor: 5, revision: 2 } });
		expect(resolveMutationRevision({ ...retry, mutationId: "new" }, facts.current, false)).toMatchObject({ code: "stale_revision" });
	});

	it("captures the updated image for automatic history and the previous image for restore or delete", () => {
		expect(decideNewEntryMutation(facts)).toMatchObject({
			status: "apply", entry: { revision: 3, updatedSeq: 9 },
			history: { reason: "auto", sourceRevision: 3, encryptedMetadata: "next", bucketStartMs: 600_000 },
		});
		expect(decideNewEntryMutation({ ...facts, forcedHistoryBefore: "before_restore" })).toMatchObject({
			history: { reason: "before_restore", sourceRevision: 2, encryptedMetadata: "previous", bucketStartMs: null },
		});
		expect(decideNewEntryMutation({ ...facts, mutation: { ...facts.mutation, op: "delete" } })).toMatchObject({
			entry: { deleted: true, blobId: null }, history: { reason: "before_delete", blobId: "old" },
		});
	});

	it("rejects purging a deleted entry with a stale revision", () => {
		expect(
			decideDeletedEntryPurge({
				current: { revision: 4, deleted: true },
				receivedRevision: 3,
				hasRestorableHistory: true,
			}),
		).toEqual({ kind: "stale_revision", expectedRevision: 4 });
	});

	it("matches restore payloads by operation and blob", () => {
		expect(
			isRestorePayloadCompatible({
				targetOp: "upsert",
				targetBlobId: "blob-1",
				restoreOp: "upsert",
				restoreBlobId: "blob-1",
			}),
		).toBe(true);
		expect(
			isRestorePayloadCompatible({
				targetOp: "upsert",
				targetBlobId: "blob-1",
				restoreOp: "delete",
				restoreBlobId: null,
			}),
		).toBe(false);
	});
});
