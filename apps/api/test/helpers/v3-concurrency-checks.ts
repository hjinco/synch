import { expect, it, vi } from "vitest";
import type { SocketGateway } from "../../src/server/modules/sync";
import { decodeBatch, ref } from "./v3-batch-checks";
import { download, publish, uploadFrame } from "./v3-binary";
import { expectCiphertext, id, json, mutation, object, plan, type Plan } from "./v3-client";
import {
  commit,
  expectUsage,
  hello,
  history,
  states,
  type SyncFixture,
  type TestSocket,
} from "./v3-socket";
import { envelope } from "./metadata-envelope";

function accepted(file: Plan, cursor: number) {
  return {
    status: "accepted",
    entryId: file.entryId,
    mutationId: file.mutationId,
    revision: file.baseRevision + 1,
    cursor,
  };
}

function delta(file: Plan) {
  const { entryId, contentRef, encryptedMetadata } = mutation(file);
  return { entryId, revision: file.baseRevision + 1, contentRef, encryptedMetadata };
}

export function concurrencyChecks(setup: SyncFixture, gateway: SocketGateway) {
  it("publishes only one of two devices' edits to the same revision", async () => {
    const { owner, peer } = await setup();
    const a = await hello(owner);
    const b = await hello(peer);
    const original = plan();
    expect(await publish(a, original)).toEqual(accepted(original, 1));
    await b.next((m) => m.type === "cursor_advanced" && m.cursor === 1);
    const edit = async (device: typeof owner, socket: TestSocket) => {
      const file = plan(object(), original.entryId, 1);
      expect(await json(device.begin(file))).toMatchObject({ phase: "sealed" });
      return { device, socket, file };
    };
    const edits = await Promise.all([edit(owner, a), edit(peer, b)]);
    const replies = await Promise.all(
      edits.map(async (edit) => {
        const reply = await commit(edit.socket, mutation(edit.file));
        expect(reply).toMatchObject({ type: "commit_mutations_committed", cursor: 2 });
        const [result] = reply.results as { status: string }[];
        return { ...edit, result };
      }),
    );
    expect(replies.map((r) => r.result.status).sort()).toEqual(["accepted", "rejected"]);
    const [winner, loser] = replies[0].result.status === "accepted" ? replies : replies.reverse();
    expect(winner.result).toEqual(accepted(winner.file, 2));
    expect(loser.result).toMatchObject({
      code: "stale_revision",
      mutationId: loser.file.mutationId,
      expectedBaseRevision: 2,
      receivedBaseRevision: 1,
    });
    expect(await loser.socket.next((m) => m.type === "cursor_advanced")).toMatchObject({
      cursor: 2,
    });
    expect(await commit(winner.socket, mutation(winner.file))).toMatchObject({
      results: [winner.result],
    });
    expect(await states(loser.socket)).toMatchObject({
      targetCursor: 2,
      entries: [delta(winner.file)],
    });
    expect(await history(loser.socket, original.entryId)).toMatchObject({
      versions: [{ sourceRevision: 2, contentRef: mutation(winner.file).contentRef }],
    });
    await expectCiphertext(
      loser.device.direct(winner.file.root.blobId, original.entryId, 2),
      winner.file.root,
    );
    expect((await loser.device.direct(loser.file.root.blobId, original.entryId, 2)).status).toBe(
      409,
    );
    expect((await loser.device.cancel(loser.file)).status).toBe(204);
    for (const socket of [a, b])
      expect(socket.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
  });

  it("races the commit of an HTTP upload with a binary upload of the same mutation", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const reader = await hello(peer);
    const file = plan();
    await json(owner.begin(file));
    const frame = await uploadFrame(file, "combined");
    const separate = commit(writer, mutation(file));
    writer.sendBinary(frame);
    const combined = await writer.next((m) => m.requestId === "combined");
    expect(combined).toEqual({
      type: "put_block_commit_result",
      requestId: "combined",
      result: accepted(file, 1),
    });
    expect(await separate).toMatchObject({ cursor: 1, results: [combined.result] });
    expect(await reader.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 1 });
    expect(await states(reader)).toMatchObject({ targetCursor: 1, entries: [delta(file)] });
    expect(reader.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
    await expectUsage(writer, 1, file.root.sizeBytes);
  });

  it("recovers a lost acknowledgement on a new socket after a peer has edited the file", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const reader = await hello(peer);
    const original = plan();
    const send = Reflect.get(gateway, "sendSocketMessage");
    const lost = vi.spyOn(gateway, "sendSocketMessage").mockImplementation(function (
      this: SocketGateway,
      connection,
      message,
    ) {
      if (message.type === "put_block_commit_result" && message.requestId === "lost") {
        this.closeSocket(connection, 1012, "lost acknowledgement");
        return false;
      }
      return send.call(this, connection, message);
    });
    try {
      writer.sendBinary(await uploadFrame(original, "lost"));
      expect(await writer.closed).toMatchObject({ code: 1012 });
      expect(writer.messages.some((m) => m.requestId === "lost")).toBe(false);
      expect(await reader.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 1 });
    } finally {
      lost.mockRestore();
    }
    const newer = plan(object(), original.entryId, 1);
    expect(await publish(reader, newer)).toEqual(accepted(newer, 2));
    const resumed = await hello(owner);
    expect(await publish(resumed, original)).toEqual(accepted(original, 1));
    expect(await commit(resumed, mutation(original))).toMatchObject({
      cursor: 1,
      results: [accepted(original, 1)],
    });
    expect(await states(resumed)).toMatchObject({ targetCursor: 2, entries: [delta(newer)] });
    expect(await download(resumed, newer, 2)).toMatchObject({
      type: "object_data",
      bytes: newer.root.bytes,
    });
    await expectUsage(resumed, 2, original.root.sizeBytes + newer.root.sizeBytes);
    expect(reader.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
  });

  it("keeps a fixed entry window while a peer edits, deletes and creates entries between pages", async () => {
    const { owner, peer } = await setup();
    const writer = await hello(owner);
    const reader = await hello(peer);
    const [a, b, c, d, e] = Array.from({ length: 5 }, () => plan());
    const initial = [a, b, c, d, e];
    await json(owner.streamBatch(...initial));
    expect((await commit(writer, ...initial.map(mutation))).cursor).toBe(5);
    const list = { sinceCursor: 0, targetCursor: null, after: null, limit: 2 };
    const head = await reader.request("list_entry_states", list);
    expect(head).toMatchObject({
      targetCursor: 5,
      hasMore: true,
      entries: [delta(a), delta(b)],
      nextAfter: { entryId: b.entryId, updatedSeq: 2 },
    });
    const edited = plan(object(), c.entryId, 1);
    const created = plan();
    const deleted = {
      entryId: d.entryId,
      mutationId: id(),
      baseRevision: 1,
      op: "delete",
      contentRef: null,
      encryptedMetadata: envelope("gone"),
    };
    await json(owner.streamBatch(edited, created));
    expect(await commit(writer, mutation(edited), deleted, mutation(created))).toMatchObject({
      results: [accepted(edited, 6), { status: "accepted", cursor: 7 }, accepted(created, 8)],
    });
    expect(
      await reader.request("list_entry_states", {
        ...list,
        targetCursor: head.targetCursor,
        after: head.nextAfter,
      }),
    ).toMatchObject({ targetCursor: 5, hasMore: false, nextAfter: null, entries: [delta(e)] });
    expect(await states(reader, 5)).toMatchObject({
      targetCursor: 8,
      hasMore: false,
      entries: [
        delta(edited),
        { entryId: d.entryId, deleted: true, revision: 2, contentRef: null },
        delta(created),
      ],
    });
  });

  it("runs simultaneous initial uploads and downloads from two devices with independent cursors", async () => {
    const { owner, peer } = await setup();
    const devices = [owner, peer];
    const sockets = await Promise.all(devices.map((device) => hello(device)));
    const groups = devices.map(() => Array.from({ length: 16 }, () => plan()));
    await Promise.all(
      devices.map(async (device, i) => {
        const group = groups[i];
        expect(await json(device.streamBatch(...group))).toMatchObject({
          results: group.map(() => ({ status: "sealed" })),
        });
        const saved = await commit(sockets[i], ...group.map(mutation));
        expect(saved.results).toMatchObject(
          group.map((item) => ({ status: "accepted", entryId: item.entryId })),
        );
      }),
    );
    const all = groups.flat();
    const size = all.reduce((sum, item) => sum + item.root.sizeBytes, 0);
    await Promise.all(
      devices.map(async (device, i) => {
        const listing = await states(sockets[i]);
        expect(listing).toMatchObject({
          targetCursor: all.length,
          entries: expect.arrayContaining(all.map((item) => expect.objectContaining(delta(item)))),
        });
        expect(listing.entries).toHaveLength(all.length);
        const incoming = groups[1 - i];
        expect(await decodeBatch(await device.getBatch(incoming.map((item) => ref(item))))).toEqual(
          incoming.map((item) => Buffer.from(item.root.bytes)),
        );
        await expectUsage(sockets[i], all.length, size);
      }),
    );
  });
}
