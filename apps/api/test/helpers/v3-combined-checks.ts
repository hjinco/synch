import { expect, it } from "vitest";
import { download, publish, uploadFrame } from "./v3-binary";
import { envelope } from "./metadata-envelope";
import { child, expectCiphertext, json, manifestReader, mutation, object, plan } from "./v3-client";
import { commit, hello, states, type SyncFixture } from "./v3-socket";

export function combinedChecks(setup: SyncFixture) {
  it("routes malformed file requests by operation and preserves the request ID", async () => {
    const { owner } = await setup();
    const socket = await hello(owner);
    const invalid = { code: "invalid_request", message: "invalid file request" };
    expect(await socket.request("put_block_commit")).toEqual({
      type: "put_block_commit_result",
      requestId: expect.any(String),
      result: { status: "failed", ...invalid },
    });
    expect(await socket.request("get_object")).toEqual({
      type: "get_object_failed",
      requestId: expect.any(String),
      ...invalid,
    });
    expect(await socket.request("heartbeat")).toMatchObject({ type: "heartbeat_ack" });
  });

  it("publishes and downloads one binary block, with receipt replay and no broadcast to the writer", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const reader = await hello(peer);
    const file = plan();
    const saved = await publish(writer, file);
    expect(saved).toEqual({
      status: "accepted",
      entryId: file.entryId,
      mutationId: file.mutationId,
      revision: 1,
      cursor: 1,
    });
    expect(await reader.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 1 });
    expect(await download(reader, file)).toMatchObject({
      type: "object_data",
      rootId: file.root.blobId,
      entryId: file.entryId,
      revision: 1,
      bytes: file.root.bytes,
    });
    expect(await download(reader, file, 2)).toMatchObject({
      type: "get_object_failed",
      code: "invalid_reference",
    });
    expect(await publish(writer, file)).toEqual(saved);
    expect(await commit(writer, mutation(file))).toMatchObject({ results: [saved] });
    expect(await publish(writer, file, envelope("other"))).toMatchObject({
      code: "mutation_conflict",
    });
    expect(await json(owner.begin(file))).toMatchObject({ phase: "receipt", cursor: 1 });
    expect(await states(reader)).toMatchObject({ targetCursor: 1 });
    expect(
      writer.messages.some((m) => m.type === "cursor_advanced" || m.type === "object_data"),
    ).toBe(false);
    expect(reader.messages.some((m) => m.type === "cursor_advanced")).toBe(false);
  });

  it("rejects a damaged socket upload before publication, including sealed and receipt replays", async () => {
    const { owner } = await setup();
    const socket = await hello(owner);
    const file = plan();
    async function corrupt(requestId: string) {
      const frame = await uploadFrame(file, requestId);
      new Uint8Array(frame)[frame.byteLength - 1] ^= 1;
      socket.sendBinary(frame);
      expect(await socket.next((m) => m.requestId === requestId)).toMatchObject({
        type: "put_block_commit_result",
        result: { status: "failed", code: "checksum_mismatch" },
      });
    }
    await corrupt("fresh");
    expect((await owner.status(file)).status).toBe(404);
    expect(await json(owner.begin(file))).toMatchObject({ phase: "sealed" });
    await corrupt("sealed");
    expect(await states(socket)).toMatchObject({ targetCursor: 0 });
    const saved = await publish(socket, file);
    expect(saved).toMatchObject({ status: "accepted", cursor: 1 });
    await corrupt("receipt");
    expect(await publish(socket, file)).toEqual(saved);
  });

  it("requires hello and limits both directions without reducing the HTTP block limit", async () => {
    const { owner } = await setup();
    const unready = await owner.connect();
    const max = 256 * 1024 + 32;
    const file = plan(object("block", max));
    unready.sendBinary(await uploadFrame(file, "early"));
    expect(await unready.closed).toMatchObject({ code: 1008 });
    expect((await owner.status(file)).status).toBe(404);
    const writer = await hello(owner);
    const ack = await writer.request("hello", { lastKnownCursor: 0 });
    expect(ack.socketFiles).toEqual({ maxCipherBytes: max, maxInFlight: 32 });
    expect(await publish(writer, file)).toMatchObject({ status: "accepted" });
    const received = await download(writer, file);
    expect(received.type).toBe("object_data");
    expect(Buffer.compare(Buffer.from(received.bytes as Uint8Array), file.root.bytes)).toBe(0);
    const large = plan(object("block", max + 1));
    expect(await publish(writer, large)).toMatchObject({
      status: "failed",
      code: "file_too_large",
    });
    expect((await owner.status(large)).status).toBe(404);
    await json(owner.begin(large));
    await commit(writer, mutation(large));
    expect(await download(writer, large)).toMatchObject({
      type: "get_object_failed",
      code: "file_too_large",
    });
    await expectCiphertext(owner.direct(large.root.blobId, large.entryId, 1), large.root);
    expect(await writer.request("heartbeat")).toMatchObject({ type: "heartbeat_ack" });
  });

  it("shares block receipts between binary uploads, HTTP and commit_mutations", async () => {
    const { owner, peer } = await setup();
    const reader = await hello(peer);
    const input = plan();
    const { entryId, mutationId, root } = input;
    const writer = await hello(owner);
    const saved = await publish(writer, input);
    expect(saved).toEqual({ status: "accepted", entryId, mutationId, cursor: 1, revision: 1 });
    expect(await reader.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 1 });
    await expectCiphertext(peer.direct(root.blobId, entryId, 1), root);
    expect(await commit(writer, mutation(input))).toMatchObject({ results: [saved] });
    expect(await publish(writer, input, envelope("changed"))).toMatchObject({
      code: "mutation_conflict",
    });
    expect(await json(owner.begin(input))).toMatchObject({ phase: "receipt", cursor: 1 });

    const reuse = plan(root, entryId, 1);
    const metadata = envelope("another name");
    expect(await publish(writer, reuse, metadata, true)).toMatchObject({ revision: 2, cursor: 2 });
    expect(await reader.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 2 });
    expect(await publish(writer, input)).toEqual(saved);
    writer.sendBinary(await uploadFrame(plan(object(), entryId, 0), "stale"));
    expect(await writer.next((m) => m.requestId === "stale")).toMatchObject({
      type: "put_block_commit_result",
      result: {
        status: "rejected",
        code: "stale_revision",
        expectedBaseRevision: 2,
        receivedBaseRevision: 0,
      },
    });
    expect(await states(reader)).toMatchObject({
      targetCursor: 2,
      entries: [{ entryId, revision: 2, encryptedMetadata: metadata }],
    });
    expect(reader.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
  });

  it("requires a separate seal and WebSocket commit for manifests", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const input = plan(object("manifest"));
    const file = mutation(input);
    const block = object();
    await json(owner.begin(input, "block", 1));
    await json(owner.declare(input, [child(block)]));
    await json(owner.put(input, block));
    await json(owner.put(input, input.root));
    const post = () =>
      owner.send(`transfers/${input.transferId}/commit`, "POST", JSON.stringify(file));
    expect((await post()).status).toBe(404);
    expect(
      (await owner.send(`transfers/${input.transferId}/commit`, "PUT", input.root.bytes)).status,
    ).toBe(404);
    expect(await commit(writer, file)).toMatchObject({ results: [{ code: "upload_not_sealed" }] });
    expect(await json(owner.status(input))).toMatchObject({ phase: "open" });
    await json(owner.seal(input));
    expect((await post()).status).toBe(404);
    expect(await states(writer)).toMatchObject({ targetCursor: 0, entries: [] });
    expect(await commit(writer, file)).toMatchObject({
      results: [{ status: "accepted", revision: 1, cursor: 1 }],
    });
    expect(await download(writer, input)).toMatchObject({
      type: "get_object_failed",
      code: "invalid_root_kind",
    });
    const reader = manifestReader(peer, input.root.blobId);
    await json(reader.acquire(input.entryId, 1));
    await expectCiphertext(reader.get(block.blobId), block);
    expect((await reader.release()).status).toBe(204);
  });

  it("accepts the maximum HTTP block with a separate commit and rejects oversized ciphertext", async () => {
    const { owner } = await setup();
    const limit = 8 * 1024 * 1024 + 32;
    const input = plan(object("block", limit));
    const metadata = mutation(input).encryptedMetadata.padEnd(6144);
    await json(owner.begin(input));
    const writer = await hello(owner);
    expect(await commit(writer, { ...mutation(input), encryptedMetadata: metadata })).toMatchObject(
      { results: [{ status: "accepted", cursor: 1, revision: 1 }] },
    );
    await expectCiphertext(owner.direct(input.root.blobId, input.entryId, 1), input.root);
    const oversized = plan(object("block", limit + 1));
    expect((await owner.begin(oversized)).status).toBe(400);
    expect((await owner.status(oversized)).status).toBe(404);
  });

  it("shares receipts for separate socket commits and concurrent binary uploads", async () => {
    const { owner } = await setup();
    const writer = await hello(owner);
    const first = plan();
    await json(owner.begin(first));
    const reply = await commit(writer, mutation(first));
    expect(reply.results).toEqual([await publish(writer, first)]);
    const next = plan(object(), first.entryId, 1);
    await json(owner.begin(next));
    const results = await Promise.all([publish(writer, next), publish(writer, next)]);
    expect(results[0]).toMatchObject({ status: "accepted", revision: 2, cursor: 2 });
    expect(results[1]).toEqual(results[0]);
    expect(await states(writer)).toMatchObject({ targetCursor: 2 });
    expect(writer.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
  });
}
