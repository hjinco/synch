import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "vitest";

import * as schema from "../../../src/server/db/do";
import { CoordinatorEntryStore } from "../../../src/server/engine/adapters/sqlite/entry-store";
import { envelope } from "../../helpers/metadata-envelope";
import {
  createAuthorizedSyncSession,
  createSyncSession,
  commitMutation,
  listEntryStates,
  uploadBlock,
} from "./helpers";

describe("sync durable object entry-state integration", () => {
  it("seeks first and late pages with bounded reads even when many entries share a sequence", async () => {
    const { stub } = await createSyncSession(testId("paging-device"));
    await runInDurableObject(stub, (_instance, state) => {
      const { sql } = state.storage;
      // The second half of the index has a single sequence, so the seek needs both keys.
      const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
      sql.exec(
        `
				WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 4096)
				INSERT INTO entries (entry_id, revision, encrypted_metadata, updated_seq, updated_at,
					updated_by_user_id, updated_by_local_vault_id)
				SELECT unhex(printf('00000000000040008000%012x', n)), 1, 'encrypted', min(n, 2048), 1,
					'user', unhex(?, '-') FROM seq
			`,
        testId("paging-device"),
      );

      // Measure the actual statements and UUID bindings generated for the store.
      const statements: { query: string; params: unknown[] }[] = [];
      const db = drizzle(state.storage, {
        schema,
        logger: { logQuery: (query, params) => statements.push({ query, params }) },
      });
      const store = new CoordinatorEntryStore({
        db,
        exec: (query, ...params) => sql.exec(query, ...params),
      });
      const limit = 100;
      const first = store.listEntryStates(0, 2048, null, limit);
      const late = store.listEntryStates(0, 2048, { updatedSeq: 2048, entryId: id(3996) }, limit);
      expect(first.map((row) => row.entryId)).toEqual(
        Array.from({ length: limit }, (_, i) => id(i + 1)),
      );
      expect(late.map((row) => row.entryId)).toEqual(
        Array.from({ length: limit }, (_, i) => id(i + 3997)),
      );
      expect(statements).toHaveLength(2);
      for (const { query, params } of statements) {
        const plan = sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)
          .toArray();
        const details = plan.map((row) => row.detail).join("\n");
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
    const { primary, stub, session, token } = await createAuthorizedSyncSession(local);
    const blobId = crypto.randomUUID();
    const entryId = crypto.randomUUID();
    const mutationId = crypto.randomUUID();
    const body = "encrypted-body-payload-padded-to-32b";
    const created = await uploadBlock(token.token, {
      mutationId,
      entryId,
      baseRevision: 0,
      blobId,
      body,
      metadata: "encrypted",
    });
    await commitMutation(stub, session, created);
    const page = await listEntryStates(stub, session, {
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 10,
      entryIds: [...Array.from({ length: 99 }, () => crypto.randomUUID()), entryId],
    });
    expect(page).not.toHaveProperty("totalEntries");
    expect(page.entries).toMatchObject([{ entryId, blobId, blobSize: body.length }]);
    await runInDurableObject(stub, (_instance, state) => {
      const row = state.storage.sql
        .exec(
          `
				SELECT typeof(entry_id) AS kind, length(entry_id) AS bytes,
					updated_by_user_id AS author, length(updated_by_local_vault_id) AS device,
					(SELECT length(mutation_id) FROM mutation_receipts WHERE mutation_id = unhex(?, '-')) AS mutation,
					length(vault_id) AS vault
				FROM entries, coordinator_state
				WHERE blob_id = unhex(?, '-') AND entry_id = unhex(?, '-')
			`,
          mutationId,
          blobId,
          entryId,
        )
        .one();
      expect(row).toEqual({
        kind: "blob",
        bytes: 16,
        author: primary.userId,
        device: 16,
        mutation: 16,
        vault: 16,
      });
    });
  });

  it("reports the uploaded encrypted body size in entry-state responses", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(testId("size-device"));
    const body = "encrypted-body-payload-padded-to-32b";
    const created = await uploadBlock(token.token, {
      mutationId: testId("sized-mutation"),
      entryId: testId("sized-entry"),
      baseRevision: 0,
      blobId: testId("sized-blob"),
      body,
      metadata: "encrypted-metadata",
    });
    await commitMutation(stub, session, created);
    const page = await listEntryStates(stub, session, {
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 10,
    });
    expect(page.entries).toEqual([
      expect.objectContaining({
        blobId: testId("sized-blob"),
        blobSize: new TextEncoder().encode(body).byteLength,
      }),
    ]);
  });

  it("returns latest entry-state deltas with retained delete tombstones", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-entry-states"),
    );
    const entryA = await uploadBlock(token.token, {
      mutationId: testId("entry-state-a-1"),
      entryId: testId("entry-a"),
      baseRevision: 0,
      metadata: "meta-a-1",
    });
    const entryB = await uploadBlock(token.token, {
      mutationId: testId("entry-state-b-1"),
      entryId: testId("entry-b"),
      baseRevision: 0,
      metadata: "meta-b-1",
    });

    await commitMutation(stub, session, entryA);
    await commitMutation(stub, session, {
      mutationId: testId("entry-state-a-2"),
      entryId: testId("entry-a"),
      op: "upsert",
      baseRevision: 1,
      contentRef: entryA.contentRef,
      encryptedMetadata: envelope("meta-a-2"),
    });
    await commitMutation(stub, session, entryB);
    await commitMutation(stub, session, {
      mutationId: testId("entry-state-b-2"),
      entryId: testId("entry-b"),
      op: "delete",
      baseRevision: 1,
      contentRef: null,
      encryptedMetadata: envelope("meta-b-delete"),
    });

    const page = await listEntryStates(stub, session, {
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 1,
    });

    expect(page).not.toHaveProperty("totalEntries");
    expect(page).toMatchObject({
      targetCursor: 4,
      hasMore: true,
      nextAfter: { updatedSeq: 2, entryId: testId("entry-a") },
    });
    const last = await listEntryStates(stub, session, {
      sinceCursor: 0,
      targetCursor: page.targetCursor,
      after: page.nextAfter,
      limit: 1,
    });
    expect(last).not.toHaveProperty("totalEntries");
    expect(last).toMatchObject({ targetCursor: 4, hasMore: false, nextAfter: null });
    expect(page.entries).toHaveLength(1);
    expect([...page.entries, ...last.entries]).toEqual([
      expect.objectContaining({
        entryId: testId("entry-a"),
        revision: 2,
        encryptedMetadata: envelope("meta-a-2"),
        deleted: false,
        updatedSeq: 2,
      }),
      expect.objectContaining({
        entryId: testId("entry-b"),
        revision: 2,
        encryptedMetadata: envelope("meta-b-delete"),
        blobSize: null,
        deleted: true,
        updatedSeq: 4,
      }),
    ]);

    const recovered = await listEntryStates(stub, session, {
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 100,
      entryIds: [
        testId("entry-b"),
        ...Array.from({ length: 99 }, (_, index) => testId(`missing-${index}`)),
      ],
    });
    expect(recovered).toMatchObject({ targetCursor: 4, hasMore: false });
    expect(recovered.entries).toEqual([
      expect.objectContaining({
        entryId: testId("entry-b"),
        revision: 2,
        deleted: true,
      }),
    ]);
  });
});
