import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it } from "bun:test";
import { decodeId } from "../../../src/server/db/do/uuid";
import type { CommitMutationPayload } from "../../../src/server/modules/sync";
import { initializeCoordinatorState } from "../../helpers/cloudflare/api";
import { envelope } from "../../helpers/metadata-envelope";
import { testId } from "../../helpers/uuid";
import { createStagedSyncSession, createSyncSession } from "./helpers";

function upsert(blobId: string, label: string, baseRevision = 0) {
	return {
		mutationId: testId(`mutation-${label}`),
		entryId: testId(`entry-${label}`),
		op: "upsert" as const,
		baseRevision,
		blobId,
		encryptedMetadata: `ciphertext-${label}`,
	};
}

describe("sync durable object mutation integration", () => {
	it("validates the entire RPC batch and single writes before any publication", async () => {
		const { stub, session } = await createSyncSession(testId("rpc-device"));
		await initializeCoordinatorState(session.vaultId);
		await runInDurableObject(stub, async (instance, state) => {
			const base = { mutationId: testId("mutation"), entryId: testId("entry"), baseRevision: 0, op: "delete" as const };
			const legacy = { ...base, encryptedMetadata: envelope("legacy", 1), blobId: null };
			const v3 = { ...base, encryptedMetadata: envelope("new"), contentRef: null };
			const invalid = { ...legacy, op: "upsert" as const };
			const rejected = { status: 400, cause: { code: "bad_request" } };
			const commit = (mutations: unknown[]) => instance.commitMutations(session, {
				type: "commit_mutations", requestId: "rpc", mutations: mutations as CommitMutationPayload[],
			});
			for (const group of [
				[legacy, v3], [v3, legacy], [legacy, { ...v3, blobId: null }], [invalid],
				[{ ...legacy, blobId: testId("root") }],
				[{ ...legacy, encryptedMetadata: envelope("bad", 99) }],
				[{ ...v3, encryptedMetadata: JSON.stringify({ version: 2 }) }], [{ ...v3, extra: true }], [],
			]) await expect(commit(group)).rejects.toMatchObject(rejected);
			await expect(instance.restoreEntryVersion(session, {
				type: "restore_entry_version", requestId: "restore", ...legacy, versionId: testId("version"), ...v3,
			})).rejects.toMatchObject(rejected);
			const { sql } = state.storage;
			expect(sql.exec("SELECT current_cursor FROM coordinator_state").one()).toMatchObject({ current_cursor: 0 });
			expect(sql.exec("SELECT * FROM entries").toArray()).toEqual([]);
			expect(sql.exec("SELECT * FROM mutation_receipts").toArray()).toEqual([]);
		});
	});

	it("rejects a duplicate mutation ID within a batch without persisting the second entry", async () => {
		const { stub, session, blobId } = await createStagedSyncSession(testId("duplicate-batch"));
		const first = upsert(blobId, "a");
		const duplicate = { ...upsert(blobId, "b"), mutationId: first.mutationId };
		await runInDurableObject(stub, async (instance, state) => {
			const { message, broadcastCursor } = await instance.commitMutations(session, {
				type: "commit_mutations", requestId: "duplicate-batch", mutations: [first, duplicate],
			});
			expect(broadcastCursor).toBe(1);
			expect(message.results).toMatchObject([
				{ status: "accepted", mutationId: first.mutationId, entryId: first.entryId, revision: 1, cursor: broadcastCursor },
				{
					status: "rejected", mutationId: duplicate.mutationId, entryId: duplicate.entryId,
					code: "duplicate_mutation_id", message: expect.any(String),
				},
			]);
			const entry = state.storage.sql.exec<{ entry_id: ArrayBuffer }>("SELECT entry_id FROM entries").one();
			expect(decodeId(entry.entry_id)).toBe(first.entryId);
		});
	});

	it("assigns consecutive cursors only to accepted mutations in a batch", async () => {
		const { stub, session, blobId } = await createStagedSyncSession(testId("cursor-batch"));
		const first = upsert(blobId, "a");
		const second = upsert(blobId, "b");
		const stale = upsert(blobId, "c", 1);
		await runInDurableObject(stub, async (instance, state) => {
			const { message, broadcastCursor } = await instance.commitMutations(session, {
				type: "commit_mutations", requestId: "cursor-batch", mutations: [first, second, stale],
			});
			expect(message.results).toMatchObject([
				{ status: "accepted", mutationId: first.mutationId, entryId: first.entryId, cursor: 1, revision: 1 },
				{ status: "accepted", mutationId: second.mutationId, entryId: second.entryId, cursor: 2, revision: 1 },
				{ status: "rejected", mutationId: stale.mutationId, entryId: stale.entryId, code: "stale_revision" },
			]);
			expect(message.cursor).toBe(2);
			expect(broadcastCursor).toBe(2);
			const { sql } = state.storage;
			expect(sql.exec("SELECT current_cursor FROM coordinator_state WHERE id = 1").one().current_cursor).toBe(2);
			const entries = sql.exec<{ entry_id: ArrayBuffer; updated_seq: number }>(
				"SELECT entry_id, updated_seq FROM entries ORDER BY updated_seq",
			).toArray();
			expect(entries.map(row => [decodeId(row.entry_id), row.updated_seq])).toEqual([
				[first.entryId, 1], [second.entryId, 2],
			]);
		});
	});

	it("deduplicates the latest mutation but rejects the same retry after a newer revision", async () => {
		const { stub, session, blobId } = await createStagedSyncSession(testId("retry"));
		const original = upsert(blobId, "a");
		const next = { ...upsert(blobId, "b", 1), entryId: original.entryId };
		await runInDurableObject(stub, async (instance, state) => {
			const commit = (requestId: string, mutation: CommitMutationPayload) => instance.commitMutations(session, {
				type: "commit_mutations", requestId, mutations: [mutation],
			});
			function storedEntry() {
				const row = state.storage.sql.exec<{
					revision: number; updated_seq: number; last_mutation_id: ArrayBuffer; encrypted_metadata: string;
				}>(
					"SELECT revision, updated_seq, last_mutation_id, encrypted_metadata FROM entries WHERE entry_id = unhex(?, '-')",
					original.entryId,
				).one();
				return { ...row, last_mutation_id: decodeId(row.last_mutation_id) };
			}

			const first = await commit("first", original);
			expect(first.message.results).toMatchObject([{ status: "accepted", revision: 1, cursor: 1 }]);
			const replay = await commit("replay", { ...original, encryptedMetadata: "ignored" });
			expect(replay.message).toEqual({ ...first.message, requestId: "replay" });
			expect(replay.broadcastCursor).toBeNull();
			expect(storedEntry()).toEqual({
				revision: 1, updated_seq: 1, last_mutation_id: original.mutationId, encrypted_metadata: original.encryptedMetadata,
			});

			const second = await commit("next", next);
			expect(second.message.results).toMatchObject([{ status: "accepted", revision: 2, cursor: 2 }]);
			const stale = await commit("old-retry", original);
			expect(stale.message).toMatchObject({
				type: "commit_mutations_committed",
				requestId: "old-retry",
				results: [{
					status: "rejected", code: "stale_revision", message: expect.any(String),
					expectedBaseRevision: 2, receivedBaseRevision: 0,
				}],
			});
			expect(stale.broadcastCursor).toBeNull();
			expect(storedEntry()).toEqual({
				revision: 2, updated_seq: 2, last_mutation_id: next.mutationId, encrypted_metadata: next.encryptedMetadata,
			});
		});
	});
});
