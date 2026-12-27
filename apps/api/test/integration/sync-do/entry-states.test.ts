import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "bun:test";

import * as schema from "../../../src/server/db/do";
import { CoordinatorEntryStore } from "../../../src/server/engine/adapters/sqlite/entry-store";
import { commitMutation, createStagedSyncSession, createSyncSession, listEntryStates } from "./helpers";

describe("sync durable object entry-state integration", () => {
	it("seeks first and late pages with bounded reads even when many entries share a sequence", async () => {
		const { stub } = await createSyncSession(testId("paging-device"));
		await runInDurableObject(stub, (_instance, state) => {
			const { sql } = state.storage;
			// The second half of the index has a single sequence, so the seek needs both keys.
			const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
			sql.exec(`
				WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 4096)
				INSERT INTO entries (entry_id, revision, encrypted_metadata, updated_seq, updated_at,
					updated_by_user_id, updated_by_local_vault_id)
				SELECT unhex(printf('00000000000040008000%012x', n)), 1, 'encrypted', min(n, 2048), 1,
					'user', unhex(?, '-') FROM seq
			`, testId("paging-device"));

			// Measure the actual statements and UUID bindings generated for the store.
			const statements: { query: string; params: unknown[] }[] = [];
			const db = drizzle(state.storage, {
				schema,
				logger: { logQuery: (query, params) => statements.push({ query, params }) },
			});
			const store = new CoordinatorEntryStore({ db, exec: (query, ...params) => sql.exec(query, ...params) });
			const limit = 100;
			const first = store.listEntryStates(0, 2048, null, limit);
			const late = store.listEntryStates(0, 2048, { updatedSeq: 2048, entryId: id(3996) }, limit);
			expect(first.map(row => row.entryId)).toEqual(Array.from({ length: limit }, (_, i) => id(i + 1)));
			expect(late.map(row => row.entryId)).toEqual(Array.from({ length: limit }, (_, i) => id(i + 3997)));
			expect(statements).toHaveLength(2);
			for (const { query, params } of statements) {
				const plan = sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params).toArray();
				const details = plan.map(row => row.detail).join("\n");
				const page = sql.exec(query, ...params);
				const returned = page.toArray().length;
				expect(details).toMatch(/SEARCH entries USING .*idx_entries_updated_seq_entry_id/);
				expect(details).not.toContain("USE TEMP B-TREE");
				expect(returned).toBe(limit);
				expect(page.rowsRead).toBeGreaterThanOrEqual(returned);
				// Allow for the seek boundary and join, but never scan the skipped prefix.
				expect(page.rowsRead).toBeLessThanOrEqual(2 * returned);
			}
		});
	});

	it("stores UUIDs as 16 bytes and resolves a full filter page using the original wire IDs", async () => {
		const local = crypto.randomUUID();
		const body = "encrypted-body";
		const { primary, stub, session, blobId } = await createStagedSyncSession(local, body);
		const entryId = crypto.randomUUID();
		const mutationId = crypto.randomUUID();
		await commitMutation(stub, session, {
			mutationId, entryId, op: "upsert", baseRevision: 0, blobId, encryptedMetadata: "encrypted",
		});
		const query = { sinceCursor: 0, targetCursor: null, after: null, limit: 10 };
		const expected = { entryId, blobId, blobSize: new TextEncoder().encode(body).byteLength };
		const page = await listEntryStates(stub, session, {
			...query,
			entryIds: [...Array.from({ length: 99 }, () => crypto.randomUUID()), entryId],
		});
		expect(page).not.toHaveProperty("totalEntries");
		expect(page.entries).toMatchObject([expected]);
		expect((await listEntryStates(stub, session, query)).entries).toMatchObject([expected]);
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

	it("returns latest entry-state deltas with retained delete tombstones", async () => {
		const { stub, session, blobId } = await createStagedSyncSession(testId("local-vault-entry-states"));

		const first = testId("entry-a");
		const second = testId("entry-b");
		for (const [label, entryId, baseRevision, op] of [
			["a-1", first, 0, "upsert"],
			["a-2", first, 1, "upsert"],
			["b-1", second, 0, "upsert"],
			["b-delete", second, 1, "delete"],
		] as const) {
			await commitMutation(stub, session, {
				mutationId: testId(`entry-state-${label}`), entryId, op, baseRevision,
				blobId: op === "delete" ? null : blobId, encryptedMetadata: `meta-${label}`,
			});
		}

		const page = await listEntryStates(stub, session, {
			sinceCursor: 0,
			targetCursor: null,
			after: null,
			limit: 1,
		});

		expect(page).not.toHaveProperty("totalEntries");
		expect(page).toMatchObject({
			targetCursor: 4, hasMore: true,
			nextAfter: { updatedSeq: 2, entryId: first },
		});
		const last = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: page.targetCursor, after: page.nextAfter, limit: 1,
		});
		expect(last).not.toHaveProperty("totalEntries");
		expect(last).toMatchObject({ targetCursor: 4, hasMore: false, nextAfter: null });
		expect(page.entries).toMatchObject([{
			entryId: first, revision: 2, encryptedMetadata: "meta-a-2", deleted: false, updatedSeq: 2,
		}]);
		expect(last.entries).toMatchObject([{
			entryId: second, revision: 2, encryptedMetadata: "meta-b-delete", blobSize: null, deleted: true, updatedSeq: 4,
		}]);

		const recovered = await listEntryStates(stub, session, {
			sinceCursor: 0, targetCursor: null, after: null, limit: 100,
			entryIds: [second, ...Array.from({ length: 99 }, (_, index) => testId(`missing-${index}`))],
		});
		expect(recovered).toMatchObject({
			targetCursor: 4, hasMore: false, entries: [{ entryId: second, revision: 2, deleted: true }],
		});
	});
});
