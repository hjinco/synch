import { publish } from "./v3-binary";
import { decodeBatch, ref } from "./v3-batch-checks";
import { envelope } from "./metadata-envelope";
import { expect, it } from "vitest";
import { id, json, mutation, object, plan } from "./v3-client";
import {
  commit,
  expectUsage,
  hello,
  history,
  states,
  type SyncDevice,
  type SyncFixture,
} from "./v3-socket";

async function legacyUpload(device: SyncDevice, entryId: string = id()) {
  const root = object();
  const response = await device.vaultRequest("blobs/" + root.blobId, "PUT", root.bytes, {
    "x-blob-size": String(root.sizeBytes),
  });
  expect(response.status).toBe(201);
  await response.text();
  const mutation = {
    entryId,
    mutationId: id(),
    op: "upsert",
    baseRevision: 0,
    blobId: root.blobId,
    encryptedMetadata: envelope("v2 metadata", 1),
  };
  return { mutation, root };
}

export function publicationChecks(setup: SyncFixture) {
  it("enforces the 8192-byte v3 metadata boundary on both upload paths and keeps valid siblings", async () => {
    const { owner, peer } = await setup();
    const socket = await hello(owner);
    const reader = await hello(peer);
    const a = plan();
    const b = plan();
    const c = plan();
    // A code-unit limit would wrongly accept the oversized envelope.
    const base = JSON.stringify({ ...JSON.parse(envelope("metadata")), label: "한" });
    const exact = base + " ".repeat(8192 - Buffer.byteLength(base));
    const over = exact + " ";
    const rejected = { status: "rejected", code: "metadata_too_large" };
    expect(await publish(socket, a, over)).toMatchObject({ ...rejected, mutationId: a.mutationId });
    expect((await owner.status(a)).status).toBe(404);
    await expectUsage(socket, 0, 0);
    expect(await publish(socket, a, exact)).toMatchObject({ status: "accepted", cursor: 1 });
    await json(owner.streamBatch(b, c));
    const invalid = { ...mutation(b), encryptedMetadata: over };
    const valid = { ...mutation(c), encryptedMetadata: exact };
    const result = await commit(socket, invalid, valid);
    expect(result.results).toMatchObject([
      { ...rejected, mutationId: b.mutationId },
      { status: "accepted", mutationId: c.mutationId, cursor: 2 },
    ]);
    expect(await json(owner.status(b))).toMatchObject({ phase: "sealed" });
    expect(await states(reader)).toMatchObject({
      targetCursor: 2,
      entries: [a, c].map((item) => ({ entryId: item.entryId, encryptedMetadata: exact })),
    });
    expect(await commit(socket, mutation(b), valid)).toMatchObject({
      results: [
        { status: "accepted", cursor: 3 },
        { status: "accepted", cursor: 2 },
      ],
    });
  });

  it("uses v2 and v3 on one socket without a protocol handshake, including a null reference", async () => {
    const { owner, peer } = await setup();
    const socket = await hello(owner);
    const other = await hello(peer, { clientType: "cli", clientVersion: "0.1.0" });
    const { mutation: legacy, root } = await legacyUpload(owner);
    const input = plan();
    const file = mutation(input);
    expect(await json(owner.begin(input))).toMatchObject({ phase: "sealed" });
    expect(await commit(socket, legacy)).toMatchObject({
      cursor: 1,
      results: [{ status: "accepted" }],
    });
    expect(await other.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 1 });
    expect(await commit(other, file)).toMatchObject({
      results: [{ status: "rejected", code: "invalid_upload" }],
    });
    const saved = await commit(socket, file);
    expect(saved).toMatchObject({
      type: "commit_mutations_committed",
      cursor: 2,
      results: [{ status: "accepted", revision: 1 }],
    });
    expect(await other.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 2 });
    expect(await json(owner.begin(input))).toMatchObject({
      phase: "receipt",
      revision: 1,
      cursor: 2,
    });
    expect(await commit(socket, file)).toMatchObject({ results: saved.results, cursor: 2 });
    expect(
      await commit(socket, { ...file, encryptedMetadata: envelope("different") }),
    ).toMatchObject({
      results: [{ status: "rejected", code: "mutation_conflict" }],
    });
    expect(await states(other)).toMatchObject({
      targetCursor: 2,
      hasMore: false,
      entries: [
        {
          entryId: legacy.entryId,
          blobId: legacy.blobId,
          blobSize: 48,
          encryptedMetadata: legacy.encryptedMetadata,
          contentRef: { rootKind: "whole", rootId: legacy.blobId },
          rootCipherBytes: 48,
        },
        {
          entryId: file.entryId,
          encryptedMetadata: file.encryptedMetadata,
          contentRef: file.contentRef,
          rootCipherBytes: 48,
        },
      ],
    });
    expect(other.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
    const whole = { entryId: legacy.entryId, rootId: legacy.blobId, revision: 1 };
    expect(
      await decodeBatch(
        await peer.getBatch([whole, ref(input), { ...whole, entryId: file.entryId }]),
      ),
    ).toEqual([Buffer.from(root.bytes), Buffer.from(input.root.bytes), "invalid_reference"]);
    const response = await peer.direct(input.root.blobId, file.entryId, 1);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(input.root.bytes);
    const remove = { op: "delete", baseRevision: 1, encryptedMetadata: envelope("deleted", 1) };
    expect(
      await commit(socket, { ...legacy, ...remove, blobId: null, mutationId: id() }),
    ).toMatchObject({ cursor: 3 });
    expect(
      await commit(socket, {
        ...remove,
        encryptedMetadata: envelope("deleted"),
        contentRef: null,
        entryId: file.entryId,
        mutationId: id(),
      }),
    ).toMatchObject({ cursor: 4, results: [{ status: "accepted", revision: 2 }] });
    expect(await states(socket, 2)).toMatchObject({
      entries: [
        {
          encryptedMetadata: envelope("deleted", 1),
          deleted: true,
          blobId: null,
          contentRef: null,
          rootCipherBytes: null,
        },
        {
          encryptedMetadata: envelope("deleted"),
          deleted: true,
          blobId: null,
          contentRef: null,
          rootCipherBytes: null,
        },
      ],
    });
  });

  it("rejects every mixed batch before touching either upload or advancing the cursor", async () => {
    const { owner } = await setup();
    const socket = await hello(owner, { clientType: "obsidian-plugin", clientVersion: "0.8.0" });
    const { mutation: legacy } = await legacyUpload(owner);
    const input = plan();
    const file = mutation(input);
    await json(owner.begin(input));
    for (const batch of [
      [legacy, file],
      [file, legacy],
      [{ ...legacy, ...file }],
      [file, { ...file, blobId: null }],
    ]) {
      expect(await commit(socket, ...batch)).toMatchObject({
        type: "session_error",
        code: "invalid_message",
      });
    }
    expect(await states(socket)).toMatchObject({ targetCursor: 0, entries: [] });
    expect(await json(owner.status(input))).toMatchObject({ phase: "sealed" });
    expect(await commit(socket, file)).toMatchObject({
      cursor: 1,
      results: [{ status: "accepted" }],
    });
    expect(await commit(socket, legacy)).toMatchObject({
      cursor: 2,
      results: [{ status: "accepted" }],
    });
  });

  it("keeps legacy whole ciphertext through v3 conversion, restore, rename and receipt replay", async () => {
    const { owner, peer } = await setup();
    const socket = await hello(owner);
    const { mutation: legacy, root } = await legacyUpload(owner);
    const { entryId, blobId } = legacy;
    const whole = { rootKind: "whole", rootId: blobId };
    await commit(socket, legacy);
    const input = plan(object("block", 64), entryId, 1);
    await json(owner.begin(input));
    const file = mutation(input);
    expect(await commit(socket, file)).toMatchObject({ cursor: 2, results: [{ revision: 2 }] });
    const page = await history(socket, entryId);
    expect(page.versions).toMatchObject([
      {
        reason: "before_v3",
        sourceRevision: 1,
        encryptedMetadata: legacy.encryptedMetadata,
        blobId,
        contentRef: whole,
        rootCipherBytes: 48,
      },
    ]);
    const [{ versionId }] = page.versions as { versionId: string }[];
    const restore = {
      mutationId: id(),
      versionId,
      entryId,
      baseRevision: 2,
      op: "upsert",
      encryptedMetadata: envelope("new sealed metadata"),
      contentRef: whole,
    };
    expect(await commit(socket, { ...restore, contentRef: file.contentRef })).toMatchObject({
      results: [{ code: "version_mismatch" }],
    });
    const restored = await commit(socket, restore);
    expect(restored).toMatchObject({
      cursor: 3,
      results: [{ revision: 3, restoredFromVersionId: versionId, restoredFromRevision: 1 }],
    });
    const rename = {
      entryId,
      mutationId: id(),
      op: "upsert",
      contentRef: whole,
      baseRevision: 3,
      encryptedMetadata: envelope("renamed"),
    };
    expect(await commit(socket, rename)).toMatchObject({
      cursor: 4,
      results: [{ status: "accepted" }],
    });
    expect(await commit(socket, restore)).toMatchObject({ cursor: 3, results: restored.results });
    for (const stale of [legacy, { ...legacy, op: "delete", blobId: null }]) {
      expect(
        await commit(socket, { ...stale, mutationId: rename.mutationId, baseRevision: 4 }),
      ).toMatchObject({ results: [{ status: "rejected", code: "commit_failed" }] });
    }
    expect(await states(socket)).toMatchObject({
      targetCursor: 4,
      entries: [
        {
          revision: 4,
          encryptedMetadata: rename.encryptedMetadata,
          contentRef: whole,
          rootCipherBytes: 48,
        },
      ],
    });
    for (const revision of [1, 4]) {
      const body = await peer.direct(blobId, entryId, revision);
      expect(body.status).toBe(200);
      expect(new Uint8Array(await body.arrayBuffer())).toEqual(root.bytes);
    }
    expect(await history(socket, entryId)).toMatchObject({
      versions: expect.arrayContaining([
        expect.objectContaining({
          reason: "before_restore",
          encryptedMetadata: file.encryptedMetadata,
          contentRef: file.contentRef,
          rootCipherBytes: 64,
        }),
      ]),
    });
  });
}
