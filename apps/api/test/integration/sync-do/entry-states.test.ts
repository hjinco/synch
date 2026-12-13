import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createAuthorizedSyncSession, createSyncSession, commitMutation, listEntryStates, uploadBlob } from "./helpers";

describe("sync durable object entry-state integration", () => {
	it("stores UUIDs as 16 bytes and resolves a full filter page using the original wire IDs", async () => {
		const local = crypto.randomUUID();
		const { primary, stub, session, token } = await createAuthorizedSyncSession(local);
		const blobId = crypto.randomUUID();
		const entryId = crypto.randomUUID();
		const mutationId = crypto.randomUUID();
		await uploadBlob(primary.vaultId, token.token, blobId, "encrypted-body");
		await commitMutation(stub, session, {
			mutationId, entryId, op: "upsert", baseRevision: 0, blobId, encryptedMetadata: "encrypted",
		});
		const page = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: null, after: null, limit: 10,
			entryIds: [...Array.from({ length: 99 }, () => crypto.randomUUID()), entryId],
		});
		expect(page).not.toHaveProperty("totalEntries");
		expect(page.entries).toMatchObject([{ entryId, blobId, blobSize: 14 }]);
		await runInDurableObject(stub, (_instance, state) => {
			const row = state.storage.sql.exec(`
				SELECT typeof(entry_id) AS kind, length(entry_id) AS bytes,
					updated_by_user_id AS author, length(updated_by_local_vault_id) AS device,
					length(last_mutation_id) AS mutation, length(vault_id) AS vault
				FROM entries, coordinator_state
				WHERE blob_id = unhex(?, '-') AND entry_id = unhex(?, '-')
			`, blobId, entryId).one();
			expect(row).toEqual({
				kind: "blob", bytes: 16, author: primary.userId, device: 16, mutation: 16, vault: 16,
			});
		});
	});

	it("reports the uploaded encrypted body size in entry-state responses", async () => {
		const { primary, stub, session, token } = await createAuthorizedSyncSession(testId("size-device"));
		const body = "encrypted-body";
		await uploadBlob(primary.vaultId, token.token, testId("sized-blob"), body);
		await commitMutation(stub, session, {
			mutationId: testId("sized-mutation"), entryId: testId("sized-entry"), op: "upsert", baseRevision: 0,
			blobId: testId("sized-blob"), encryptedMetadata: "encrypted-metadata",
		});
		const page = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: null, after: null, limit: 10,
		});
		expect(page.entries).toEqual([expect.objectContaining({
			blobId: testId("sized-blob"), blobSize: new TextEncoder().encode(body).byteLength,
		})]);
	});

	it("returns latest entry-state deltas with retained delete tombstones", async () => {
		const { stub, session } = await createSyncSession(testId("local-vault-entry-states"));

		await commitMutation(stub, session, {
			mutationId: testId("entry-state-a-1"),
			entryId: testId("entry-a"),
			op: "upsert",
			baseRevision: 0,
			blobId: null,
			encryptedMetadata: "meta-a-1",
		});
		await commitMutation(stub, session, {
			mutationId: testId("entry-state-a-2"),
			entryId: testId("entry-a"),
			op: "upsert",
			baseRevision: 1,
			blobId: null,
			encryptedMetadata: "meta-a-2",
		});
		await commitMutation(stub, session, {
			mutationId: testId("entry-state-b-1"),
			entryId: testId("entry-b"),
			op: "upsert",
			baseRevision: 0,
			blobId: null,
			encryptedMetadata: "meta-b-1",
		});
		await commitMutation(stub, session, {
			mutationId: testId("entry-state-b-2"),
			entryId: testId("entry-b"),
			op: "delete",
			baseRevision: 1,
			blobId: null,
			encryptedMetadata: "meta-b-delete",
		});

		const page = await listEntryStates(stub, session, {
			sinceCursor: 0,
			targetCursor: null,
			after: null,
			limit: 1,
		});

		expect(page).not.toHaveProperty("totalEntries");
		expect(page).toMatchObject({
			targetCursor: 4, hasMore: true,
			nextAfter: { updatedSeq: 2, entryId: testId("entry-a") },
		});
		const last = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: page.targetCursor, after: page.nextAfter, limit: 1,
		});
		expect(last).not.toHaveProperty("totalEntries");
		expect(last).toMatchObject({ targetCursor: 4, hasMore: false, nextAfter: null });
		expect(page.entries).toHaveLength(1);
		expect([...page.entries, ...last.entries]).toEqual([
			expect.objectContaining({
				entryId: testId("entry-a"),
				revision: 2,
				encryptedMetadata: "meta-a-2",
				deleted: false,
				updatedSeq: 2,
			}),
			expect.objectContaining({
				entryId: testId("entry-b"),
				revision: 2,
				encryptedMetadata: "meta-b-delete",
				blobSize: null,
				deleted: true,
				updatedSeq: 4,
			}),
		]);

		const recovered = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: null, after: null, limit: 100,
			entryIds: [testId("entry-b"), ...Array.from({ length: 99 }, (_, index) => testId(`missing-${index}`))],
		});
		expect(recovered).toMatchObject({ targetCursor: 4, hasMore: false });
		expect(recovered.entries).toEqual([expect.objectContaining({
			entryId: testId("entry-b"), revision: 2, deleted: true,
		})]);
	});
});
