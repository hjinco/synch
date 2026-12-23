import { describe, expect, it } from "vitest";

import { decideDeletedEntryPurge, planEntryChange } from "./entry-policy";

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
    cursor: 8,
    author: { vaultId: "v", userId: "u", localVaultId: "l" },
    now: 700_000,
    versionExpiresAt: 800_000,
    origin: "edit",
  } satisfies Parameters<typeof planEntryChange>[0];
  const options = { replay: "receipt", promoteWhole: false } as const;

  it("skips initial history and starts a new automatic bucket exactly at five minutes", () => {
    const create = { ...facts.mutation, baseRevision: 0 };
    expect(planEntryChange({ ...facts, current: null, mutation: create }, options)).toMatchObject({
      status: "apply",
      history: null,
    });
    expect(planEntryChange({ ...facts, now: 299_999 }, options)).toMatchObject({
      history: { bucketStartMs: 0 },
    });
    expect(planEntryChange({ ...facts, now: 300_000 }, options)).toMatchObject({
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
    expect(planEntryChange(facts, options)).toMatchObject({
      status: "apply",
      entry: { revision: 3, updatedSeq: 9, lastMutationId: null },
      history: {
        reason: "auto",
        sourceRevision: 3,
        encryptedMetadata: "next",
        bucketStartMs: 600_000,
      },
    });
    expect(planEntryChange({ ...facts, origin: "restore" }, options)).toMatchObject({
      history: {
        reason: "before_restore",
        sourceRevision: 2,
        encryptedMetadata: "previous",
        bucketStartMs: null,
      },
    });
    expect(
      planEntryChange({ ...facts, mutation: { ...facts.mutation, op: "delete" } }, options),
    ).toMatchObject({
      entry: { deleted: true, blobId: null },
      history: { reason: "before_delete", blobId: "old" },
    });
  });

  it("captures the previous image once as a deletion when restoring a tombstone", () => {
    expect(
      planEntryChange(
        {
          ...facts,
          origin: "restore",
          mutation: { ...facts.mutation, op: "delete", blobId: null },
        },
        options,
      ),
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
});
