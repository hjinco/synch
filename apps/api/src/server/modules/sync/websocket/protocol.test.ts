import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { testId } from "../../../../../test/helpers/uuid";
import { describe, expect, it } from "vitest";

import { formatClientControlMessageError, parseClientControlMessage } from "./protocol";

describe("sync protocol schema", () => {
  it("keeps upload sessions and manifest reads on HTTP", () => {
    const transferId = testId("transfer");
    const rootId = testId("root");
    const entryId = testId("entry");
    const read = { rootId, readId: testId("read") };
    for (const request of [
      {
        type: "begin_upload",
        plan: {
          transferId,
          entryId,
          mutationId: testId("mutation"),
          baseRevision: 0,
          reuseRoot: false,
          root: { blobId: rootId, kind: "manifest", sizeBytes: 64 },
          memberKind: "block",
          expectedMembers: 1,
        },
      },
      {
        type: "declare_members",
        transferId,
        parentId: rootId,
        batch: 0,
        children: [{ blobId: testId("child"), kind: "block", sizeBytes: 64, intent: "new" }],
      },
      ...["upload_status", "renew_upload", "seal_upload", "cancel_upload"].map((type) => ({
        type,
        transferId,
      })),
      { type: "acquire_read", ...read, entryId, revision: 1 },
      { type: "release_read", ...read },
      { type: "list_members", ...read },
    ]) {
      expect(
        parseClientControlMessage({ requestId: "test", ...request }).success,
        request.type,
      ).toBe(false);
    }
  });

  it.each(
    [
      [],
      [""],
      ["bad-id"],
      [testId("entry").toUpperCase()],
      Array.from({ length: 101 }, (_, index) => testId(`entry-${index}`)),
    ].map((entryIds) => ({ entryIds })),
  )("rejects invalid recovery entry IDs $entryIds", ({ entryIds }) => {
    expect(
      parseClientControlMessage({
        type: "list_entry_states",
        requestId: "recovery",
        sinceCursor: 0,
        targetCursor: null,
        after: null,
        limit: 100,
        entryIds,
      }).success,
    ).toBe(false);
  });

  it("accepts a valid hello message", () => {
    const parsed = parseClientControlMessage({
      type: "hello",
      requestId: "request-hello",
      clientType: "cli",
      clientVersion: "0.1.0",
      lastKnownCursor: 0,
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected hello message to parse");
    }

    expect(parsed.data).toEqual({
      type: "hello",
      requestId: "request-hello",
      clientType: "cli",
      clientVersion: "0.1.0",
      lastKnownCursor: 0,
    });
  });

  it("rejects a negative hello cursor", () => {
    const parsed = parseClientControlMessage({
      type: "hello",
      requestId: "request-hello",
      clientType: "cli",
      clientVersion: "0.1.0",
      lastKnownCursor: -1,
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) {
      throw new Error("expected hello message to fail");
    }

    expect(formatClientControlMessageError(parsed.error)).toContain("lastKnownCursor");
  });

  it("accepts a local vault detach request", () => {
    const parsed = parseClientControlMessage({
      type: "detach_local_vault",
      requestId: "request-detach",
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected detach local vault message to parse");
    }

    expect(parsed.data).toEqual({
      type: "detach_local_vault",
      requestId: "request-detach",
    });
  });

  it("accepts an entry-state delta page request", () => {
    const parsed = parseClientControlMessage({
      type: "list_entry_states",
      requestId: "request-entry-states",
      sinceCursor: 12,
      targetCursor: 20,
      after: {
        updatedSeq: 14,
        entryId: testId("entry-1"),
      },
      limit: 100,
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected entry states message to parse");
    }

    expect(parsed.data).toEqual({
      type: "list_entry_states",
      requestId: "request-entry-states",
      sinceCursor: 12,
      targetCursor: 20,
      after: {
        updatedSeq: 14,
        entryId: testId("entry-1"),
      },
      limit: 100,
    });
  });

  it("accepts an entry history request", () => {
    const parsed = parseClientControlMessage({
      type: "list_entry_versions",
      requestId: "request-history",
      entryId: testId("entry-1"),
      before: null,
      limit: 100,
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected entry history message to parse");
    }

    expect(parsed.data).toEqual({
      type: "list_entry_versions",
      requestId: "request-history",
      entryId: testId("entry-1"),
      before: null,
      limit: 100,
    });
  });

  it("accepts a deleted entries request", () => {
    const parsed = parseClientControlMessage({
      type: "list_deleted_entries",
      requestId: "request-deleted",
      before: {
        deletedAt: 20,
        entryId: testId("entry-1"),
      },
      limit: 25,
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected deleted entries message to parse");
    }

    expect(parsed.data).toEqual({
      type: "list_deleted_entries",
      requestId: "request-deleted",
      before: {
        deletedAt: 20,
        entryId: testId("entry-1"),
      },
      limit: 25,
    });
  });

  it("accepts an entry restore request", () => {
    const parsed = parseClientControlMessage({
      type: "restore_entry_version",
      requestId: "request-restore",
      entryId: testId("entry-1"),
      versionId: testId("version-1"),
      baseRevision: 2,
      op: "upsert",
      blobId: testId("blob-1"),
      encryptedMetadata: "ciphertext",
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected entry restore message to parse");
    }

    expect(parsed.data).toEqual({
      type: "restore_entry_version",
      requestId: "request-restore",
      entryId: testId("entry-1"),
      versionId: testId("version-1"),
      baseRevision: 2,
      op: "upsert",
      blobId: testId("blob-1"),
      encryptedMetadata: "ciphertext",
    });
  });

  it("accepts an entry restore batch request", () => {
    const parsed = parseClientControlMessage({
      type: "restore_entry_versions",
      requestId: "request-restore-batch",
      restores: [
        {
          entryId: testId("entry-1"),
          versionId: testId("version-1"),
          baseRevision: 2,
          op: "upsert",
          blobId: testId("blob-1"),
          encryptedMetadata: "ciphertext",
        },
      ],
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected entry restore batch message to parse");
    }

    expect(parsed.data).toEqual({
      type: "restore_entry_versions",
      requestId: "request-restore-batch",
      restores: [
        {
          entryId: testId("entry-1"),
          versionId: testId("version-1"),
          baseRevision: 2,
          op: "upsert",
          blobId: testId("blob-1"),
          encryptedMetadata: "ciphertext",
        },
      ],
    });
  });

  it("accepts a commit batch", () => {
    const parsed = parseClientControlMessage({
      type: "commit_mutations",
      requestId: "request-commit",
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          op: "delete",
          baseRevision: 1,
          blobId: null,
          encryptedMetadata: "ciphertext",
        },
      ],
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("expected commit batch to parse");
    }

    expect(parsed.data).toEqual({
      type: "commit_mutations",
      requestId: "request-commit",
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          op: "delete",
          baseRevision: 1,
          blobId: null,
          encryptedMetadata: "ciphertext",
        },
      ],
    });
  });

  it("rejects a blank entry id", () => {
    const parsed = parseClientControlMessage({
      type: "commit_mutations",
      requestId: "request-commit",
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: "   ",
          op: "upsert",
          baseRevision: 0,
          blobId: testId("blob-1"),
          encryptedMetadata: "ciphertext",
        },
      ],
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) {
      throw new Error("expected commit mutation to fail");
    }

    expect(formatClientControlMessageError(parsed.error)).toContain("mutations.0.entryId");
  });

  it("rejects an upsert mutation without a blob id", () => {
    const parsed = parseClientControlMessage({
      type: "commit_mutations",
      requestId: "request-commit",
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          op: "upsert",
          baseRevision: 0,
          blobId: null,
          encryptedMetadata: "ciphertext",
        },
      ],
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) {
      throw new Error("expected upsert mutation to fail");
    }

    expect(formatClientControlMessageError(parsed.error)).toContain("mutations.0.blobId");
  });

  it("rejects a delete mutation that still includes a blob id", () => {
    const parsed = parseClientControlMessage({
      type: "commit_mutations",
      requestId: "request-commit",
      mutations: [
        {
          mutationId: testId("mutation-1"),
          entryId: testId("entry-1"),
          op: "delete",
          baseRevision: 1,
          blobId: testId("blob-1"),
          encryptedMetadata: "ciphertext",
        },
      ],
    });

    expect(parsed.success).toBe(false);
    if (parsed.success) {
      throw new Error("expected delete mutation to fail");
    }

    expect(formatClientControlMessageError(parsed.error)).toContain("mutations.0.blobId");
  });

  it("accepts presence watch and update messages", () => {
    const watch = parseClientControlMessage({
      type: "watch_presence",
      entryIds: [testId("entry-1"), testId("entry-2")],
    });
    expect(watch.success).toBe(true);
    expect(
      parseClientControlMessage({
        type: "watch_presence",
        entryId: testId("entry-1"),
      }).success,
    ).toBe(false);

    const update = parseClientControlMessage({
      type: "presence_update",
      entryId: testId("entry-1"),
      selection: presenceSelection(3, 4),
    });
    expect(update.success).toBe(true);
    if (!update.success) {
      throw new Error("expected presence update to parse");
    }
    expect(update.data).toEqual({
      type: "presence_update",
      entryId: testId("entry-1"),
      selection: presenceSelection(3, 4),
    });

    const clear = parseClientControlMessage({
      type: "presence_clear",
    });
    expect(clear.success).toBe(true);

    const unwatch = parseClientControlMessage({ type: "unwatch_presence" });
    expect(unwatch.success).toBe(true);
  });

  it("rejects a presence update without an active file", () => {
    const parsed = parseClientControlMessage({
      type: "presence_update",
      entryId: testId("entry-1"),
    });
    expect(parsed.success).toBe(false);
  });
});

function presenceSelection(line: number, ch: number) {
  return {
    anchor: { line, ch },
    head: { line, ch },
  };
}

describe("commit request format", () => {
  const common = {
    entryId: testId("entry"),
    mutationId: testId("mutation"),
    op: "upsert",
    baseRevision: 0,
    encryptedMetadata: " " + envelope("sealed") + " ",
  };
  const v2 = { ...common, encryptedMetadata: envelope("legacy", 1), blobId: testId("whole") };
  const v3 = {
    ...common,
    contentRef: { rootId: testId("root"), rootKind: "block" },
    transferId: testId("upload"),
  };
  const remove = { ...common, contentRef: null, op: "delete", baseRevision: 1 };
  const parse = (...mutations: unknown[]) =>
    parseClientControlMessage({
      type: "commit_mutations",
      requestId: "batch",
      mutations,
    });

  it("chooses the batch format by field presence, preserving exact v3 ciphertext", () => {
    expect(parse(v2).success).toBe(true);
    expect(parse(v3, remove)).toMatchObject({ success: true, data: { mutations: [v3, remove] } });
    expect(parse(remove, v3).success).toBe(true);
    expect(parse({ ...remove, versionId: testId("history") }).success).toBe(true);
    expect(parse({ ...v2, op: "delete", blobId: null }).success).toBe(true);
    expect(parse(...Array(100).fill(v3)).success).toBe(true);
    expect(parse(...Array(101).fill(v3)).success).toBe(false);
  });

  it.each([
    "{",
    "[]",
    "null",
    "true",
    "123",
    JSON.stringify(envelope("double")),
    envelope("unsupported", 99),
    JSON.stringify({ version: "2", nonce: "a", ciphertext: "b" }),
    JSON.stringify({ nonce: "a", ciphertext: "b" }),
    ...[1, 2].flatMap((version) => [
      JSON.stringify({ version }),
      JSON.stringify({ version, nonce: "a", ciphertext: " " }),
      JSON.stringify({ version, nonce: null, ciphertext: "b" }),
    ]),
  ])("rejects an unknown or incomplete metadata envelope %# on both paths", (encryptedMetadata) => {
    expect(parse({ ...v2, encryptedMetadata }).success).toBe(false);
    expect(parse({ ...v3, encryptedMetadata }).success).toBe(false);
  });

  it.each(
    [
      [v2, v3],
      [v3, v2],
      [remove, v2],
      [v2, remove],
      [{ ...remove, blobId: null }],
      [{ ...v2, ...v3 }],
      [{ ...v2, transferId: v3.transferId }],
      [{ ...v3, versionId: testId("version") }],
      [{ ...remove, transferId: v3.transferId }],
      [{ ...v3, contentRef: null }],
      [{ ...common, contentRef: { ...v3.contentRef, rootKind: "page" } }],
      [{ ...v3, contentRef: { ...v3.contentRef, rootKind: "whole" } }],
      [{ ...v2, encryptedMetadata: v3.encryptedMetadata }],
      [{ ...v3, encryptedMetadata: v2.encryptedMetadata }],
      [{ ...v3, encryptedMetadata: envelope("wrong", 99) }],
      [{ ...v3, encryptedMetadata: "a\0b" }],
      [{ ...v3, plaintext: "unexpected" }],
      [{ ...v3, contentRef: { ...v3.contentRef, blobId: v2.blobId } }],
      [{ ...v3, mutationId: " " + v3.mutationId }],
      [common],
    ].map((mutations) => ({ mutations })),
  )("rejects ambiguous or incomplete batches %#", ({ mutations }) => {
    expect(parse(...mutations).success).toBe(false);
  });
});
