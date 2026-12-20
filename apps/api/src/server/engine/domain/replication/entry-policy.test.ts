import { describe, expect, it } from "vitest";

import {
  decideDeletedEntryPurge,
  decideNewEntryMutation,
  rejectStaleMutation,
  resolveMutationReplay,
} from "./entry-policy";
import { decideRestore } from "./restore-policy";

describe("entry policy", () => {
  const facts = {
    current: {
      entryId: "e",
      revision: 2,
      blobId: "old",
      encryptedMetadata: "previous",
      deleted: false,
      updatedSeq: 5,
      lastMutationId: "prior",
    },
    mutation: {
      entryId: "e",
      mutationId: "m",
      baseRevision: 2,
      op: "upsert",
      blobId: "blob",
      encryptedMetadata: "next",
    },
    blob: "available",
    cursor: 8,
    author: { vaultId: "v", userId: "u", localVaultId: "l" },
    now: 700_000,
    versionExpiresAt: 800_000,
    origin: "edit",
  } satisfies Parameters<typeof decideNewEntryMutation>[0];

  it("resolves duplicates and replay independently of base revision", () => {
    const retry = { ...facts.mutation, mutationId: "prior", baseRevision: 0 };
    expect(resolveMutationReplay(retry, facts.current, true)).toMatchObject({
      code: "duplicate_mutation_id",
    });
    expect(resolveMutationReplay(retry, facts.current, false)).toMatchObject({
      status: "replayed",
      result: { cursor: 5, revision: 2 },
    });
    expect(resolveMutationReplay({ ...retry, mutationId: "new" }, facts.current, false)).toBeNull();
  });

  it("checks the base revision of a new mutation against the current revision or zero", () => {
    expect(rejectStaleMutation(facts.mutation, facts.current)).toBeNull();
    expect(rejectStaleMutation({ ...facts.mutation, baseRevision: 0 }, null)).toBeNull();
    expect(rejectStaleMutation(facts.mutation, null)).toMatchObject({
      entryId: "e",
      mutationId: "m",
      code: "stale_revision",
      expectedBaseRevision: 0,
      receivedBaseRevision: 2,
    });
  });

  it("skips initial history and starts a new automatic bucket exactly at five minutes", () => {
    const create = { ...facts.mutation, baseRevision: 0 };
    expect(decideNewEntryMutation({ ...facts, current: null, mutation: create })).toMatchObject({
      status: "apply",
      history: null,
    });
    expect(decideNewEntryMutation({ ...facts, now: 299_999 })).toMatchObject({
      history: { bucketStartMs: 0 },
    });
    expect(decideNewEntryMutation({ ...facts, now: 300_000 })).toMatchObject({
      history: {
        reason: "auto",
        bucketStartMs: 300_000,
        createdAt: 300_000,
        expiresAt: 800_000,
        createdByUserId: "u",
        createdByLocalVaultId: "l",
        blobId: "blob",
      },
    });
  });

  it("captures the updated image for automatic history and the previous image for restore or delete", () => {
    expect(decideNewEntryMutation(facts)).toMatchObject({
      status: "apply",
      entry: { revision: 3, updatedSeq: 9 },
      history: {
        reason: "auto",
        sourceRevision: 3,
        encryptedMetadata: "next",
        bucketStartMs: 600_000,
      },
    });
    expect(decideNewEntryMutation({ ...facts, origin: "restore" })).toMatchObject({
      history: {
        reason: "before_restore",
        sourceRevision: 2,
        encryptedMetadata: "previous",
        bucketStartMs: null,
      },
    });
    expect(
      decideNewEntryMutation({ ...facts, mutation: { ...facts.mutation, op: "delete" } }),
    ).toMatchObject({
      entry: { deleted: true, blobId: null },
      history: { reason: "before_delete", blobId: "old" },
    });
  });

  it("captures the previous image once as a deletion when restoring a tombstone", () => {
    expect(
      decideNewEntryMutation({
        ...facts,
        origin: "restore",
        mutation: { ...facts.mutation, op: "delete", blobId: null },
      }),
    ).toMatchObject({
      history: {
        reason: "before_delete",
        opType: "upsert",
        sourceRevision: 2,
        blobId: "old",
        bucketStartMs: null,
      },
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
    const request = {
      entryId: "e",
      versionId: "v",
      baseRevision: 2,
      op: "upsert",
      blobId: "old",
      encryptedMetadata: "sealed",
    } as const;
    const target = { sourceRevision: 1, op: "upsert", blobId: "old", expiresAt: 800_000 } as const;
    expect(decideRestore(request, facts.current, target, facts.now)).toEqual({
      status: "ready",
      entryId: "e",
      versionId: "v",
      sourceRevision: 1,
      mutation: {
        entryId: "e",
        baseRevision: 2,
        op: "upsert",
        blobId: "old",
        encryptedMetadata: "sealed",
      },
    });
    for (const change of [{ op: "delete" }, { blobId: "different" }] as const) {
      expect(
        decideRestore({ ...request, ...change }, facts.current, target, facts.now),
      ).toMatchObject({ status: "rejected", code: "version_mismatch" });
    }
  });
});
