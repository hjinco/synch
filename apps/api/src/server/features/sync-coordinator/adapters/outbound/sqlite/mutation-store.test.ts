import { afterEach, describe, expect, it } from "vitest";

import {
	closeAllTestSqliteCoordinators,
	createSqliteCoordinator,
	testSession,
} from "../../../../../../../test/helpers/sqlite-coordinator";

afterEach(() => {
	closeAllTestSqliteCoordinators();
});

describe("sqlite backend: mutation commits", () => {
	it("accepts a fresh upsert and advances the cursor", async () => {
		const { mutationService, entryStore } = await createSqliteCoordinator();
		const session = testSession();

		const result = await mutationService.commitMutations(session, {
			type: "commit_mutations",
			requestId: "req-1",
			mutations: [
				{
					mutationId: "mutation-1",
					entryId: "entry-1",
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "ciphertext-a",
				},
			],
		});

		expect(result.message.results).toMatchObject([
			{
				status: "accepted",
				mutationId: "mutation-1",
				entryId: "entry-1",
				revision: 1,
			},
		]);
		expect(entryStore.readEntry("entry-1")).toMatchObject({
			entry_id: "entry-1",
			revision: 1,
			encrypted_metadata: "ciphertext-a",
			deleted: 0,
		});
	});

	it("rejects duplicate mutation ids within the same batch", async () => {
		const { mutationService } = await createSqliteCoordinator();
		const session = testSession();

		const result = await mutationService.commitMutations(session, {
			type: "commit_mutations",
			requestId: "req-dup",
			mutations: [
				{
					mutationId: "dup",
					entryId: "entry-1",
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "a",
				},
				{
					mutationId: "dup",
					entryId: "entry-2",
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "b",
				},
			],
		});

		expect(result.message.results).toMatchObject([
			{ status: "accepted", mutationId: "dup" },
			{ status: "rejected", mutationId: "dup", code: "duplicate_mutation_id" },
		]);
	});

	it("rejects a stale base revision", async () => {
		const { mutationService } = await createSqliteCoordinator();
		const session = testSession();
		const commit = (mutationId: string, baseRevision: number) =>
			mutationService.commitMutations(session, {
				type: "commit_mutations",
				requestId: `req-${mutationId}`,
				mutations: [
					{
						mutationId,
						entryId: "entry-1",
						op: "upsert",
						baseRevision,
						blobId: null,
						encryptedMetadata: "ciphertext",
					},
				],
			});

		await commit("mutation-1", 0);
		const stale = await commit("mutation-2", 0);

		expect(stale.message.results).toMatchObject([
			{
				status: "rejected",
				mutationId: "mutation-2",
				code: "stale_revision",
				expectedBaseRevision: 1,
				receivedBaseRevision: 0,
			},
		]);
	});

	it("replays an already-applied mutation id idempotently", async () => {
		const { mutationService } = await createSqliteCoordinator();
		const session = testSession();
		const message = {
			type: "commit_mutations" as const,
			requestId: "req-replay",
			mutations: [
				{
					mutationId: "mutation-1",
					entryId: "entry-1",
					op: "upsert" as const,
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "ciphertext",
				},
			],
		};

		const first = await mutationService.commitMutations(session, message);
		const replay = await mutationService.commitMutations(session, message);

		expect(replay.message.results).toEqual(first.message.results);
	});

	it("advances only for new writes in a batch with a replay and a rejection", async () => {
		const { mutationService, cursorStore, historyStore, blobStore } = await createSqliteCoordinator();
		const session = testSession();
		const blobId = "mixed-batch-blob";
		const now = Date.now();
		blobStore.persistStage(blobId, { sizeBytes: 16, now, deleteAfter: now + 60_000 });
		const original = {
			entryId: "existing", mutationId: "original", baseRevision: 0,
			op: "upsert" as const, blobId, encryptedMetadata: "v1",
		};
		const message = { type: "commit_mutations" as const, requestId: "mixed" };
		await mutationService.commitMutations(session, { ...message, mutations: [original] });
		const update = { ...original, mutationId: "update", baseRevision: 1, encryptedMetadata: "v2" };
		const fresh = { ...original, mutationId: "fresh", entryId: "other" };
		const stale = { ...original, mutationId: "stale" };
		const mixed = await mutationService.commitMutations(session, {
			...message, mutations: [fresh, original, stale, update],
		});
		expect(mixed.message.results).toMatchObject([
			{ status: "accepted", cursor: 2 },
			{ status: "accepted", cursor: 1 },
			{ status: "rejected", code: "stale_revision" },
			{ status: "accepted", cursor: 3 },
		]);
		expect(mixed.message.cursor).toBe(3);
		expect(mixed.broadcastCursor).toBe(3);

		const replay = await mutationService.commitMutations(session, {
			...message, mutations: [fresh, stale],
		});
		expect(replay.message.cursor).toBe(2);
		expect(replay.broadcastCursor).toBeNull();
		expect(cursorStore.currentCursor()).toBe(3);
		expect(historyStore.listEntryVersions("existing", null, 0, 10)).toMatchObject([
			{ source_revision: 2, encrypted_metadata: "v2" },
		]);
		expect(historyStore.listEntryVersions("other", null, 0, 10)).toEqual([]);
	});

	it("commits accepted mutations in a batch alongside a rejected sibling", async () => {
		const { mutationService, entryStore, cursorStore } =
			await createSqliteCoordinator();
		const session = testSession();

		const result = await mutationService.commitMutations(session, {
			type: "commit_mutations",
			requestId: "req-partial",
			mutations: [
				{
					mutationId: "mutation-ok",
					entryId: "entry-1",
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "ciphertext-a",
				},
				{
					mutationId: "mutation-bad-blob",
					entryId: "entry-2",
					op: "upsert",
					baseRevision: 0,
					blobId: "unstaged-blob",
					encryptedMetadata: "ciphertext-b",
				},
			],
		});

		expect(result.message.results).toMatchObject([
			{ status: "accepted", mutationId: "mutation-ok", entryId: "entry-1" },
			{
				status: "rejected",
				mutationId: "mutation-bad-blob",
				code: "blob_not_staged",
			},
		]);
		expect(entryStore.readEntry("entry-1")).toMatchObject({ revision: 1 });
		expect(entryStore.readEntry("entry-2")).toBeNull();
		expect(cursorStore.currentCursor()).toBe(1);
	});

	it("accepts exactly one of several concurrent commits racing the same base revision", async () => {
		const { mutationService, entryStore, cursorStore } =
			await createSqliteCoordinator();
		const session = testSession();

		// Each commit's DB work runs inside a single synchronous
		// better-sqlite3 transaction with no `await` in the middle, so
		// Promise.all here can't actually interleave two commits' reads and
		// writes - this pins that invariant. If a future change threads an
		// `await` into the transaction body, this test starts failing instead
		// of silently double-accepting a stale base revision.
		const attempts = await Promise.all(
			Array.from({ length: 5 }, (_, index) =>
				mutationService.commitMutations(session, {
					type: "commit_mutations",
					requestId: `req-race-${index}`,
					mutations: [
						{
							mutationId: `mutation-race-${index}`,
							entryId: "entry-1",
							op: "upsert",
							baseRevision: 0,
							blobId: null,
							encryptedMetadata: `ciphertext-${index}`,
						},
					],
				}),
			),
		);

		const results = attempts.map((attempt) => attempt.message.results[0]);
		expect(
			results.filter((result) => result.status === "accepted"),
		).toHaveLength(1);
		expect(
			results.filter((result) => result.status === "rejected"),
		).toHaveLength(4);
		expect(
			results
				.filter((result) => result.status === "rejected")
				.every((result) => result.code === "stale_revision"),
		).toBe(true);
		expect(entryStore.readEntry("entry-1")).toMatchObject({ revision: 1 });
		expect(cursorStore.currentCursor()).toBe(1);
	});

	it("captures before_restore history when commit options request it", async () => {
		const { mutationService, historyStore } = await createSqliteCoordinator();
		const session = testSession();

		await mutationService.commitMutations(session, {
			type: "commit_mutations",
			requestId: "req-1",
			mutations: [
				{
					mutationId: "m1",
					entryId: "entry-1",
					op: "upsert",
					baseRevision: 0,
					blobId: null,
					encryptedMetadata: "ciphertext-v1",
				},
			],
		});
		await mutationService.commitMutations(
			session,
			{
				type: "commit_mutations",
				requestId: "req-2",
				mutations: [
					{
						mutationId: "m2",
						entryId: "entry-1",
						op: "upsert",
						baseRevision: 1,
						blobId: null,
						encryptedMetadata: "ciphertext-v2",
					},
				],
			},
			{ forcedHistoryBefore: "before_restore" },
		);

		const versions = historyStore.listEntryVersions("entry-1", null, 0, 10);
		expect(versions.map((version) => version.reason)).toEqual([
			"before_restore",
		]);
		expect(versions[0]).toMatchObject({
			entry_id: "entry-1",
			source_revision: 1,
			encrypted_metadata: "ciphertext-v1",
		});
	});
});
