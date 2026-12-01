import { describe, expect, it } from "vitest";

import { createAuthorizedSyncSession, createSyncSession, commitMutation, listEntryStates, uploadBlob } from "./helpers";

describe("sync durable object entry-state integration", () => {
	it("reports the uploaded encrypted body size in entry-state responses", async () => {
		const { primary, stub, session, token } = await createAuthorizedSyncSession("size-device");
		const body = "encrypted-body";
		await uploadBlob(primary.vaultId, token.token, "sized-blob", body);
		await commitMutation(stub, session, {
			mutationId: "sized-mutation", entryId: "sized-entry", op: "upsert", baseRevision: 0,
			blobId: "sized-blob", encryptedMetadata: "encrypted-metadata",
		});
		const page = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: null, after: null, limit: 10,
		});
		expect(page.entries).toEqual([expect.objectContaining({
			blobId: "sized-blob", blobSize: new TextEncoder().encode(body).byteLength,
		})]);
	});

	it("returns latest entry-state deltas with retained delete tombstones", async () => {
		const { stub, session } = await createSyncSession("local-vault-entry-states");

		await commitMutation(stub, session, {
			mutationId: "entry-state-a-1",
			entryId: "entry-a",
			op: "upsert",
			baseRevision: 0,
			blobId: null,
			encryptedMetadata: "meta-a-1",
		});
		await commitMutation(stub, session, {
			mutationId: "entry-state-a-2",
			entryId: "entry-a",
			op: "upsert",
			baseRevision: 1,
			blobId: null,
			encryptedMetadata: "meta-a-2",
		});
		await commitMutation(stub, session, {
			mutationId: "entry-state-b-1",
			entryId: "entry-b",
			op: "upsert",
			baseRevision: 0,
			blobId: null,
			encryptedMetadata: "meta-b-1",
		});
		await commitMutation(stub, session, {
			mutationId: "entry-state-b-2",
			entryId: "entry-b",
			op: "delete",
			baseRevision: 1,
			blobId: null,
			encryptedMetadata: "meta-b-delete",
		});

		const page = await listEntryStates(stub, session, {
			sinceCursor: 0,
			targetCursor: null,
			after: null,
			limit: 10,
		});

		expect(page.targetCursor).toBe(4);
		expect(page.hasMore).toBe(false);
		expect(page.entries).toEqual([
			expect.objectContaining({
				entryId: "entry-a",
				revision: 2,
				encryptedMetadata: "meta-a-2",
				deleted: false,
				updatedSeq: 2,
			}),
			expect.objectContaining({
				entryId: "entry-b",
				revision: 2,
				encryptedMetadata: "meta-b-delete",
				blobSize: null,
				deleted: true,
				updatedSeq: 4,
			}),
		]);

		const recovered = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: null, after: null, limit: 100,
			entryIds: ["entry-b", ...Array.from({ length: 99 }, (_, index) => `missing-${index}`)],
		});
		expect(recovered).toMatchObject({ targetCursor: 4, totalEntries: 1, hasMore: false });
		expect(recovered.entries).toEqual([expect.objectContaining({
			entryId: "entry-b", revision: 2, deleted: true,
		})]);
	});
});
