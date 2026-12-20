import { expect, it } from "vitest";
import {
  batchBody,
  batchHeaders,
  expectCiphertext,
  json,
  mutation,
  object,
  plan,
  type Plan,
} from "./v3-client";
import { commit, expectUsage, hello, states, type SyncFixture } from "./v3-socket";

function sealed({ transferId, mutationId }: Plan) {
  return { transferId, mutationId, status: "sealed", expiresAt: expect.any(Number) };
}

export function ref({ entryId, root }: Plan, revision = 1) {
  return { entryId, rootId: root.blobId, revision };
}

async function readBatch(
  response: Response,
  receive: (index: number, data: Buffer | string) => void,
) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  const reader = response.body!.getReader();
  const seen = new Set<number>();
  let count = 0;
  let buffer = Buffer.alloc(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = Buffer.concat([buffer, value]);
    if (!count && buffer.length >= 6) {
      expect(buffer.toString("ascii", 0, 4)).toBe("SGB1");
      count = buffer.readUInt16BE(4);
      expect(count).toBeGreaterThan(0);
      buffer = buffer.subarray(6);
    }
    while (buffer.length >= 8) {
      const index = buffer.readUInt16BE(0);
      const error = buffer.readUInt16BE(2);
      const size = buffer.readUInt32BE(4);
      if (index >= count || seen.has(index) || (error && size)) throw new Error("invalid record");
      const end = 8 + error + size;
      if (end > buffer.length) break;
      receive(index, error ? buffer.toString("ascii", 8, end) : buffer.subarray(8, end));
      seen.add(index);
      buffer = buffer.subarray(end);
    }
  }
  expect(count).toBeGreaterThan(0);
  expect(buffer.length).toBe(0);
  expect(seen.size).toBe(count);
  return count;
}

export async function decodeBatch(response: Response) {
  const records: (Buffer | string)[] = [];
  await readBatch(response, (index, data) => {
    records[index] = data;
  });
  return records;
}

export function batchChecks(setup: SyncFixture) {
  it(
    "streams 256 separate roots through SBT2 and SGB1, including the item size limit",
    { timeout: 60_000 },
    async () => {
      const { owner, peer, setQuota } = await setup();
      const socket = await hello(owner);
      await setQuota(64 * 1024 * 1024);
      const items = Array.from({ length: 256 }, (_, i) => {
        const root = object("block", 131072);
        root.bytes.fill(i);
        return plan(root);
      });
      const results = items.map(sealed);
      expect(await json(owner.streamBatch(...items))).toEqual({ results });
      expect(await json(owner.streamBatch(...items.slice(0, 16)))).toEqual({
        results: results.slice(0, 16),
      });
      for (let i = 0; i < items.length; i += 100) {
        const group = items.slice(i, i + 100);
        expect((await commit(socket, ...group.map(mutation))).cursor).toBe(i + group.length);
      }
      const response = await peer.getBatch(items.map((item) => ref(item)));
      const count = await readBatch(response, (index, data) => {
        expect(typeof data !== "string" && data.equals(items[index].root.bytes)).toBe(true);
      });
      expect(count).toBe(256);
    },
  );

  it.each([1, 2] as const)(
    "stops SBT%i on quota and retries the sealed prefix over SBT2 without double charging",
    async (version) => {
      const { owner, peer, setQuota } = await setup();
      const socket = await hello(owner);
      const a = plan(object("block", 80));
      const b = plan(object("block", 64));
      const c = plan(object("block", 32));
      const limit = a.root.sizeBytes + c.root.sizeBytes;
      await setQuota(limit);
      expect(
        await json(
          owner.send("transfers/batch", "PUT", await batchBody([a, b, c], version), batchHeaders),
        ),
      ).toMatchObject({
        results: [
          sealed(a),
          { status: "rejected", code: "quota_exceeded" },
          { status: "not_attempted" },
        ],
      });
      for (const missing of [b, c]) expect((await owner.status(missing)).status).toBe(404);
      expect(await states(socket)).toMatchObject({ targetCursor: 0, entries: [] });
      await expectUsage(socket, 0, a.root.sizeBytes);
      expect(await commit(socket, mutation(a))).toMatchObject({
        results: [{ status: "accepted" }],
      });
      expect(await json(owner.begin(c))).toMatchObject({ phase: "sealed" });
      await setQuota(limit + b.root.sizeBytes);
      expect(await json(owner.streamBatch(a, b, c))).toMatchObject({
        results: [{ status: "receipt", cursor: 1 }, sealed(b), sealed(c)],
      });
      expect(await commit(socket, mutation(b), mutation(c))).toMatchObject({
        results: [
          { status: "accepted", cursor: 2 },
          { status: "accepted", cursor: 3 },
        ],
      });
      await expectUsage(socket, 3, limit + b.root.sizeBytes);
      expect(await decodeBatch(await peer.getBatch([ref(c), ref(a), ref(b)]))).toEqual(
        [c, a, b].map((item) => Buffer.from(item.root.bytes)),
      );
    },
  );

  it("isolates a bad checksum, a wrong revision, and an oversized direct read", async () => {
    const { owner, peer } = await setup();
    const socket = await hello(owner);
    const [a, b, c] = [plan(), plan(), plan(object("block", 131073))];
    const body = await batchBody([a, b], 2);
    body[6 + 76] ^= 1;
    expect(await json(owner.send("transfers/batch", "PUT", body, batchHeaders))).toMatchObject({
      results: [{ status: "rejected", code: "checksum_mismatch" }, sealed(b)],
    });
    expect((await owner.status(a)).status).toBe(404);
    await json(owner.begin(c));
    expect(await commit(socket, mutation(b), mutation(c))).toMatchObject({ cursor: 2 });
    expect(await decodeBatch(await peer.getBatch([ref(b, 2), ref(c), ref(b)]))).toEqual([
      "invalid_reference",
      "file_too_large",
      Buffer.from(b.root.bytes),
    ]);
    await expectCiphertext(peer.direct(c.root.blobId, c.entryId, 1), c.root);
  });

  it("accepts the SBT1 encoding vector and isolates a stale revision", async () => {
    const { owner } = await setup();
    let sequence = 0;
    const uuid = () => "00000000-0000-4000-8000-" + String(++sequence).padStart(12, "0");
    const items = [0, 1].map((baseRevision) => {
      const item = plan(object("block", 32 + baseRevision));
      item.root.bytes.fill(baseRevision);
      return {
        transferId: uuid(),
        mutationId: uuid(),
        entryId: uuid(),
        baseRevision,
        root: { ...item.root, blobId: uuid() },
      };
    });
    const vector = await batchBody(items);
    expect(vector).toHaveLength(287);
    expect(Buffer.from(await crypto.subtle.digest("SHA-256", vector)).toString("hex")).toBe(
      "9206c0d5799af4faf9323b8601bcab43d4eaf4cd2703f25bb7fc7eecb3c479ee",
    );
    expect(
      await json(
        owner.send("transfers/batch", "PUT", vector, { ...batchHeaders, authorization: "" }),
        401,
      ),
    ).toMatchObject({ error: "unauthorized" });
    expect((await owner.status(items[0])).status).toBe(404);
    expect(await json(owner.batch(...items))).toMatchObject({
      results: [sealed(items[0]), { status: "rejected", code: "stale_revision" }],
    });
    expect((await owner.status(items[1])).status).toBe(404);
  });

  it("only publishes selected batch items on WebSocket commit and shares single-PUT receipts", async () => {
    const { owner, peer } = await setup();
    const writer = await owner.connect();
    expect(await writer.request("hello", { lastKnownCursor: 0 })).toMatchObject({
      blockPutBatch: { version: 2, maxItems: 256, maxItemCipherBytes: 131072 },
      blockGetBatch: { version: 1, maxItems: 256, maxItemCipherBytes: 131072 },
    });
    const reader = await hello(peer);
    const a = plan(object("block", 32));
    const b = plan(object("block", 65568));
    const c = plan();
    await json(owner.begin(a));
    expect(await json(owner.batch(a, b, c))).toEqual({ results: [a, b, c].map(sealed) });
    expect(await json(peer.batch(a, c))).toMatchObject({
      results: [a, c].map(() => ({ status: "rejected", code: "upload_forbidden" })),
    });
    expect(await json(owner.begin(b))).toMatchObject({ phase: "sealed" });
    expect(await states(reader)).toMatchObject({ targetCursor: 0, entries: [] });
    expect(reader.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
    expect((await peer.direct(b.root.blobId, b.entryId, 1)).status).toBe(409);
    const saved = await commit(writer, mutation(b), mutation(a));
    expect(saved).toMatchObject({
      cursor: 2,
      results: [
        { status: "accepted", entryId: b.entryId, cursor: 1 },
        { status: "accepted", entryId: a.entryId, cursor: 2 },
      ],
    });
    expect(await reader.next((m) => m.type === "cursor_advanced")).toMatchObject({ cursor: 2 });
    await expectCiphertext(peer.direct(b.root.blobId, b.entryId, 1), b.root);
    await expectCiphertext(peer.direct(a.root.blobId, a.entryId, 1), a.root);
    expect(await json(owner.batch(c, a, b))).toMatchObject({
      results: [sealed(c), { status: "receipt", cursor: 2 }, { status: "receipt", cursor: 1 }],
    });
    expect(await json(owner.begin(b))).toMatchObject({ phase: "receipt", cursor: 1 });
    expect(await commit(writer, mutation(b), mutation(a))).toMatchObject({
      results: saved.results,
    });
    expect((await owner.cancel(c)).status).toBe(204);
    expect(await states(reader)).toMatchObject({ targetCursor: 2 });
    expect(reader.messages.filter((m) => m.type === "cursor_advanced")).toEqual([]);
  });

  it("stores 32 distinct blocks at the 1 MiB frame limit in one request", async () => {
    const { owner } = await setup();
    const items = Array.from({ length: 32 }, (_, i) => {
      const root = object("block", i === 31 ? 32654 : 32660);
      root.bytes.fill(i);
      return plan(root);
    });
    const body = await batchBody(items);
    expect(body).toHaveLength(1048576);
    const result = await json(owner.send("transfers/batch", "PUT", body, batchHeaders));
    expect(result).toEqual({ results: items.map(sealed) });
    const socket = await hello(owner);
    expect(await states(socket)).toMatchObject({ targetCursor: 0 });
    expect(await commit(socket, ...items.map(mutation))).toMatchObject({ cursor: 32 });
    for (const { root, entryId } of [items[0], items[16], items[31]]) {
      await expectCiphertext(owner.direct(root.blobId, entryId, 1), root);
    }
  });

  it("checks framing before admission and keeps a damaged ciphertext out of storage", async () => {
    const { owner } = await setup();
    const a = plan();
    const b = plan();
    const body = await batchBody([a, b]);
    const send = (data: BodyInit) => owner.send("transfers/batch", "PUT", data, batchHeaders);
    expect(await json(send(body.subarray(0, -1)), 400)).toMatchObject({ error: "invalid_batch" });
    // Stream without Content-Length so the server reads the offending byte.
    // Early header rejection can close the socket while the client is still writing.
    const oversized = new Uint8Array(1048577);
    expect(await json(send(new Blob([oversized]).stream()), 413)).toMatchObject({
      error: "batch_too_large",
    });
    oversized.set(body);
    expect(await json(send(new Blob([oversized]).stream()), 413)).toMatchObject({
      error: "batch_too_large",
    });
    expect((await owner.status(a)).status).toBe(404);
    body[body.length - 1] ^= 1;
    expect(await json(send(body))).toMatchObject({
      results: [sealed(a), { status: "rejected", code: "checksum_mismatch" }],
    });
    expect((await owner.status(b)).status).toBe(404);
    expect(await json(owner.begin(b))).toMatchObject({ phase: "sealed" });
    expect(await json(owner.batch({ ...b, baseRevision: 1 }, a))).toMatchObject({
      results: [{ status: "rejected", code: "upload_conflict" }, sealed(a)],
    });
  });
}
