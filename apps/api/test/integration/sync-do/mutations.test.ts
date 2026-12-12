import { decodeId } from "../../../src/server/db/do/uuid";
import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { initializeCoordinatorState } from "../../helpers/api";
import type { CommitMutationPayload } from "../../../src/server/modules/sync";
import { createSyncSession } from "./helpers";

describe("sync durable object mutation integration", () => {
	it("rejects duplicate mutation ids in the same batch", async () => {
		const { stub, session } = await createSyncSession(testId("local-vault-a"));
		await initializeCoordinatorState(session.vaultId);

		const committed = await runInDurableObject(stub, async (instance, state) => {
			const result = await instance.commitMutations(session, {
				type: "commit_mutations",
				requestId: "request-duplicate-batch",
				mutations: [
					{
						mutationId: testId("mutation-duplicate"),
						entryId: testId("entry-1"),
						op: "upsert",
						baseRevision: 0,
						blobId: null,
						encryptedMetadata: "ciphertext-a",
					},
					{
						mutationId: testId("mutation-duplicate"),
						entryId: testId("entry-2"),
						op: "upsert",
						baseRevision: 0,
						blobId: null,
						encryptedMetadata: "ciphertext-b",
					},
				],
			});
			const entries = state.storage.sql
				.exec<{ entry_id: ArrayBuffer }>("SELECT entry_id FROM entries ORDER BY entry_id")
				.toArray()
				.map((entry) => decodeId(entry.entry_id));

			return { result, entries };
		});

		expect(committed.result.message.results).toMatchObject([
			{
				status: "accepted",
				mutationId: testId("mutation-duplicate"),
				entryId: testId("entry-1"),
				revision: 1,
			},
			{
				status: "rejected",
				mutationId: testId("mutation-duplicate"),
				entryId: testId("entry-2"),
				code: "duplicate_mutation_id",
				message: expect.any(String),
			},
		]);
		expect(committed.result.broadcastCursor).toEqual(expect.any(Number));
		expect(committed.result.message.results[0]).toMatchObject({ cursor: committed.result.broadcastCursor });
		expect(committed.entries).toEqual([testId("entry-1")]);
	});

	it("assigns consecutive cursors to accepted mutations in one batch", async () => {
		const { stub, session } = await createSyncSession(testId("local-vault-a"));
		await initializeCoordinatorState(session.vaultId);

		const committed = await runInDurableObject(stub, async (instance, state) => {
			const result = await instance.commitMutations(session, {
				type: "commit_mutations",
				requestId: "request-cursor-batch",
				mutations: [
					{
						mutationId: testId("mutation-a"),
						entryId: testId("entry-a"),
						op: "upsert",
						baseRevision: 0,
						blobId: null,
						encryptedMetadata: "ciphertext-a",
					},
					{
						mutationId: testId("mutation-b"),
						entryId: testId("entry-b"),
						op: "upsert",
						baseRevision: 0,
						blobId: null,
						encryptedMetadata: "ciphertext-b",
					},
					{
						mutationId: testId("mutation-c"),
						entryId: testId("entry-c"),
						op: "upsert",
						baseRevision: 1,
						blobId: null,
						encryptedMetadata: "ciphertext-c",
					},
				],
			});
			const stateRow = state.storage.sql
				.exec<{ current_cursor: number }>(
					"SELECT current_cursor FROM coordinator_state WHERE id = 1",
				)
				.toArray()[0];
			const entries = state.storage.sql
				.exec<{ entry_id: ArrayBuffer; updated_seq: number }>(
					"SELECT entry_id, updated_seq FROM entries ORDER BY updated_seq",
				)
				.toArray();

			return {
				result,
				currentCursor: Number(stateRow?.current_cursor ?? 0),
				entries: entries.map((entry) => ({
					entryId: decodeId(entry.entry_id),
					updatedSeq: Number(entry.updated_seq),
				})),
			};
		});

		expect(committed.result.message.results).toMatchObject([
			{
				status: "accepted",
				mutationId: testId("mutation-a"),
				entryId: testId("entry-a"),
				cursor: 1,
				revision: 1,
			},
			{
				status: "accepted",
				mutationId: testId("mutation-b"),
				entryId: testId("entry-b"),
				cursor: 2,
				revision: 1,
			},
			{
				status: "rejected",
				mutationId: testId("mutation-c"),
				entryId: testId("entry-c"),
				code: "stale_revision",
			},
		]);
		expect(committed.result.message.cursor).toBe(2);
		expect(committed.result.broadcastCursor).toBe(2);
		expect(committed.currentCursor).toBe(2);
		expect(committed.entries).toEqual([
			{ entryId: testId("entry-a"), updatedSeq: 1 },
			{ entryId: testId("entry-b"), updatedSeq: 2 },
		]);
	});

	it("deduplicates a latest idempotent retry from the entry row", async () => {
		const { stub, session } = await createSyncSession(testId("local-vault-a"));
		await initializeCoordinatorState(session.vaultId);

		const retried = await runInDurableObject(stub, async (instance, state) => {
			const first = await instance.commitMutation(session, {
				type: "commit_mutation",
				requestId: "request-first",
				mutation: {
					mutationId: testId("mutation-1"),
					entryId: testId("entry-1"),
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "ciphertext-a",
				},
			});
			const second = await instance.commitMutation(session, {
				type: "commit_mutation",
				requestId: "request-second",
				mutation: {
					mutationId: testId("mutation-1"),
					entryId: testId("entry-1"),
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "ciphertext-b",
				},
			});
			const entry = state.storage.sql
				.exec<{ updated_seq: number; last_mutation_id: ArrayBuffer | null }>(
					"SELECT updated_seq, last_mutation_id FROM entries WHERE entry_id = unhex(?, '-')",
					testId("entry-1"),
				)
				.toArray()[0];

			return {
				first,
				second,
				updatedSeq: Number(entry?.updated_seq ?? 0),
				lastMutationId: entry?.last_mutation_id ? decodeId(entry.last_mutation_id) : null,
			};
		});

		expect(retried.first.message).toMatchObject({ type: "commit_accepted", cursor: retried.updatedSeq });
		expect(retried.second.message).toEqual({
			...retried.first.message,
			requestId: "request-second",
		});
		expect(retried.second.broadcastCursor).toBeNull();
		expect(retried.lastMutationId).toBe(testId("mutation-1"));
	});

	it("rejects an old retry after a newer mutation is committed", async () => {
		const { stub, session } = await createSyncSession(testId("local-vault-a"));
		await initializeCoordinatorState(session.vaultId);

		const retried = await runInDurableObject(stub, async (instance, state) => {
			const mutationA: CommitMutationPayload = {
				mutationId: testId("mutation-a"),
				entryId: testId("entry-1"),
				op: "upsert",
				baseRevision: 0,
				blobId: null,
				encryptedMetadata: "ciphertext-a",
			};

			const first = await instance.commitMutation(session, {
				type: "commit_mutation",
				requestId: "request-a",
				mutation: mutationA,
			});
			const second = await instance.commitMutation(session, {
				type: "commit_mutation",
				requestId: "request-b",
				mutation: {
					mutationId: testId("mutation-b"),
					entryId: testId("entry-1"),
					op: "upsert",
					baseRevision: 1,
					blobId: null,
					encryptedMetadata: "ciphertext-b",
				},
			});
			const oldRetry = await instance.commitMutation(session, {
				type: "commit_mutation",
				requestId: "request-a-retry",
				mutation: mutationA,
			});
			const entry = state.storage.sql
				.exec<{
					revision: number;
					encrypted_metadata: string;
					last_mutation_id: ArrayBuffer | null;
				}>(
					"SELECT revision, encrypted_metadata, last_mutation_id FROM entries WHERE entry_id = unhex(?, '-')",
					testId("entry-1"),
				)
				.toArray()[0];

			return { first, second, oldRetry, entry: { ...entry, last_mutation_id: entry.last_mutation_id && decodeId(entry.last_mutation_id) } };
		});

		expect(retried.first.message).toMatchObject({
			type: "commit_accepted",
			revision: 1,
		});
		expect(retried.second.message).toMatchObject({
			type: "commit_accepted",
			revision: 2,
		});
		expect(retried.oldRetry).toEqual({
			message: {
				type: "commit_rejected",
				requestId: "request-a-retry",
				code: "stale_revision",
				message: expect.any(String),
				expectedBaseRevision: 2,
				receivedBaseRevision: 0,
			},
			broadcastCursor: null,
		});
		expect(retried.entry).toMatchObject({
			revision: 2,
			encrypted_metadata: "ciphertext-b",
			last_mutation_id: testId("mutation-b"),
		});
	});
});
