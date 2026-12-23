import { decodeId } from "../../../src/server/db/do/uuid";
import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { initializeCoordinatorState } from "../../helpers/api";
import type { V3Mutation } from "../../../src/server/engine";
import { envelope } from "../../helpers/metadata-envelope";
import { createAuthorizedSyncSession, createSyncSession, uploadBlock } from "./helpers";

describe("sync durable object mutation integration", () => {
  it("validates the entire RPC batch and single writes before any publication", async () => {
    const { stub, session } = await createSyncSession(testId("rpc-device"));
    await initializeCoordinatorState(session.vaultId);
    await runInDurableObject(stub, async (instance, state) => {
      const base = {
        mutationId: testId("mutation"),
        entryId: testId("entry"),
        baseRevision: 0,
        op: "delete" as const,
      };
      const legacy = { ...base, encryptedMetadata: envelope("legacy", 1), blobId: null };
      const v3 = { ...base, encryptedMetadata: envelope("new"), contentRef: null };
      const invalid = { ...legacy, op: "upsert" as const };
      const rejected = { status: 400, cause: { code: "bad_request" } };
      const commit = (mutations: unknown[]) =>
        instance.commitMutations(session, {
          type: "commit_mutations",
          requestId: "rpc",
          mutations: mutations as V3Mutation[],
        });
      for (const group of [
        [legacy],
        [legacy, v3],
        [v3, legacy],
        [legacy, { ...v3, blobId: null }],
        [invalid],
        [{ ...legacy, blobId: testId("root") }],
        [{ ...v3, encryptedMetadata: envelope("bad", 99) }],
        [{ ...v3, encryptedMetadata: JSON.stringify({ version: 2 }) }],
        [{ ...v3, extra: true }],
        [],
      ])
        await expect(commit(group)).rejects.toMatchObject(rejected);
      const { sql } = state.storage;
      expect(sql.exec("SELECT current_cursor FROM coordinator_state").one()).toMatchObject({
        current_cursor: 0,
      });
      expect(sql.exec("SELECT * FROM entries").toArray()).toEqual([]);
      expect(sql.exec("SELECT * FROM mutation_receipts").toArray()).toEqual([]);
    });
  });

  it("rejects duplicate mutation ids in the same batch", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(testId("local-vault-a"));
    const first = await uploadBlock(token.token, {
      mutationId: testId("mutation-duplicate"),
      entryId: testId("entry-1"),
      baseRevision: 0,
      metadata: "ciphertext-a",
    });

    const committed = await runInDurableObject(stub, async (instance, state) => {
      const result = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-duplicate-batch",
        mutations: [
          first,
          {
            mutationId: testId("mutation-duplicate"),
            entryId: testId("entry-2"),
            op: "upsert",
            baseRevision: 0,
            contentRef: first.contentRef,
            encryptedMetadata: envelope("ciphertext-b"),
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
        code: "mutation_conflict",
        message: expect.any(String),
      },
    ]);
    expect(committed.result.broadcastCursor).toEqual(expect.any(Number));
    expect(committed.result.message.results[0]).toMatchObject({
      cursor: committed.result.broadcastCursor,
    });
    expect(committed.entries).toEqual([testId("entry-1")]);
  });

  it("assigns consecutive cursors to accepted mutations in one batch", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(testId("local-vault-a"));
    const mutationA = await uploadBlock(token.token, {
      mutationId: testId("mutation-a"),
      entryId: testId("entry-a"),
      baseRevision: 0,
      metadata: "ciphertext-a",
    });
    const mutationB = await uploadBlock(token.token, {
      mutationId: testId("mutation-b"),
      entryId: testId("entry-b"),
      baseRevision: 0,
      metadata: "ciphertext-b",
    });

    const committed = await runInDurableObject(stub, async (instance, state) => {
      const result = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-cursor-batch",
        mutations: [
          mutationA,
          mutationB,
          {
            mutationId: testId("mutation-c"),
            entryId: testId("entry-c"),
            op: "delete",
            baseRevision: 1,
            contentRef: null,
            encryptedMetadata: envelope("ciphertext-c"),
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

  it("deduplicates a latest idempotent retry from the mutation receipt", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(testId("local-vault-a"));
    const mutation = await uploadBlock(token.token, {
      mutationId: testId("mutation-1"),
      entryId: testId("entry-1"),
      baseRevision: 0,
      metadata: "ciphertext-a",
    });

    const retried = await runInDurableObject(stub, async (instance, state) => {
      const first = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-first",
        mutations: [mutation],
      });
      const second = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-second",
        mutations: [mutation],
      });
      const entry = state.storage.sql
        .exec<{ updated_seq: number }>(
          "SELECT updated_seq FROM entries WHERE entry_id = unhex(?, '-')",
          testId("entry-1"),
        )
        .toArray()[0];
      const receipt = state.storage.sql
        .exec<{ mutation_id: ArrayBuffer }>(
          "SELECT mutation_id FROM mutation_receipts WHERE mutation_id = unhex(?, '-')",
          testId("mutation-1"),
        )
        .toArray()[0];

      return {
        first,
        second,
        updatedSeq: Number(entry?.updated_seq ?? 0),
        receiptMutationId: receipt?.mutation_id ? decodeId(receipt.mutation_id) : null,
      };
    });

    expect(retried.first.message).toMatchObject({
      results: [{ status: "accepted", cursor: retried.updatedSeq }],
    });
    expect(retried.second.message).toEqual({
      ...retried.first.message,
      requestId: "request-second",
    });
    expect(retried.second.broadcastCursor).toBeNull();
    expect(retried.receiptMutationId).toBe(testId("mutation-1"));
  });

  it("replays an earlier receipt after a newer mutation and rejects a new stale mutation", async () => {
    const { stub, session, token } = await createAuthorizedSyncSession(testId("local-vault-a"));
    const mutationA = await uploadBlock(token.token, {
      mutationId: testId("mutation-a"),
      entryId: testId("entry-1"),
      baseRevision: 0,
      metadata: "ciphertext-a",
    });

    const retried = await runInDurableObject(stub, async (instance, state) => {
      const first = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-a",
        mutations: [mutationA],
      });
      const second = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-b",
        mutations: [
          {
            mutationId: testId("mutation-b"),
            entryId: testId("entry-1"),
            op: "upsert",
            baseRevision: 1,
            contentRef: mutationA.contentRef,
            encryptedMetadata: envelope("ciphertext-b"),
          },
        ],
      });
      const oldRetry = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-a-retry",
        mutations: [mutationA],
      });
      const stale = await instance.commitMutations(session, {
        type: "commit_mutations",
        requestId: "request-stale",
        mutations: [
          {
            mutationId: testId("mutation-stale"),
            entryId: testId("entry-1"),
            op: "upsert",
            baseRevision: 0,
            contentRef: mutationA.contentRef,
            encryptedMetadata: envelope("ciphertext-stale"),
          },
        ],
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

      return {
        first,
        second,
        oldRetry,
        stale,
        entry: {
          ...entry,
          last_mutation_id: entry.last_mutation_id && decodeId(entry.last_mutation_id),
        },
      };
    });

    expect(retried.first.message).toMatchObject({
      results: [{ status: "accepted", revision: 1 }],
    });
    expect(retried.second.message).toMatchObject({
      results: [{ status: "accepted", revision: 2 }],
    });
    expect(retried.oldRetry).toMatchObject({
      message: {
        type: "commit_mutations_committed",
        requestId: "request-a-retry",
        results: [
          {
            status: "accepted",
            mutationId: testId("mutation-a"),
            revision: 1,
            cursor: 1,
          },
        ],
      },
      broadcastCursor: null,
    });
    expect(retried.stale).toMatchObject({
      message: {
        type: "commit_mutations_committed",
        requestId: "request-stale",
        results: [
          {
            status: "rejected",
            code: "stale_revision",
            message: expect.any(String),
            expectedBaseRevision: 2,
            receivedBaseRevision: 0,
          },
        ],
      },
      broadcastCursor: null,
    });
    expect(retried.entry).toMatchObject({
      revision: 2,
      encrypted_metadata: envelope("ciphertext-b"),
    });
  });
});
