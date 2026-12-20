import { afterEach, expect, it, vi } from "vitest";
import { VerifiedBlock } from "../../../engine";
import { testSocketSession } from "../../../../../test/helpers/coordinator";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author } from "../../../../../test/helpers/vault-engine";
import { binaryFrame, uploadFrame } from "../../../../../test/helpers/v3-binary";
import {
  digest,
  id,
  json,
  mutation,
  object,
  plan,
  type Plan,
} from "../../../../../test/helpers/v3-client";
import { hashRequest } from "../../../engine/application/digest";
import { canonicalMutation } from "../../../engine/domain/replication/v3-mutation";
import { barrier, blockMutation, routeFixture } from "../../../../../test/helpers/v3-route";
import { decodeSocketMessage } from "../websocket/protocol";
import { decodeBlockCommit } from "./socket-files";

afterEach(() => {
  vi.useRealTimers();
  closeAllTestSqliteCoordinators();
});

function get({ root, entryId }: Plan) {
  return {
    type: "get_object" as const,
    requestId: id(),
    rootId: root.blobId,
    entryId,
    revision: 1,
  };
}

it("accepts only the binary upload opcode, strict UTF-8, a valid block header and its exact ciphertext", async () => {
  const file = plan(object("block", 32));
  const { root, ...ids } = file;
  const header = {
    ...ids,
    requestId: "r",
    rootId: root.blobId,
    sizeBytes: root.sizeBytes,
    reuseRoot: false,
    encryptedMetadata: mutation(file).encryptedMetadata,
    checksum: await digest(root),
  };
  const valid = binaryFrame(header, root.bytes);
  expect(decodeSocketMessage(valid)).toMatchObject({ type: "put_block_commit", body: root.bytes });
  const badUtf = valid.slice(0);
  new Uint8Array(badUtf)[6] = 0xff;
  for (const frame of [
    new ArrayBuffer(0),
    valid.slice(0, 2),
    valid.slice(0, 9),
    badUtf,
    binaryFrame(header, root.bytes, 2),
    binaryFrame({ ...header, requestId: "x".repeat(129) }, root.bytes),
  ]) {
    expect(decodeSocketMessage(frame)).toMatchObject({
      type: "session_error",
      code: "invalid_message",
    });
  }
  const invalid = {
    type: "put_block_commit_result",
    requestId: "r",
    result: { status: "failed", code: "invalid_request" },
  };
  for (const changes of [
    { type: "get_object" },
    { reuseRoot: true },
    { checksum: undefined },
    { checksum: "bad" },
    { encryptedMetadata: "plaintext" },
    { rootKind: "manifest" },
    { sizeBytes: 31 },
    { baseRevision: -1 },
    { entryId: "x" },
  ]) {
    expect(decodeSocketMessage(binaryFrame({ ...header, ...changes }, root.bytes))).toMatchObject(
      invalid,
    );
  }
  expect(decodeSocketMessage(valid.slice(0, -1))).toMatchObject(invalid);
  expect(decodeSocketMessage(binaryFrame(header, new Uint8Array(33)))).toMatchObject(invalid);
  expect(
    decodeSocketMessage(JSON.stringify({ type: "put_block_commit", ...header })),
  ).toMatchObject(invalid);
  expect(
    decodeSocketMessage(JSON.stringify({ ...get(file), requestId: "r", pageId: id() })),
  ).toMatchObject({
    type: "get_object_failed",
    requestId: "r",
    code: "invalid_request",
  });
});

it("rejects oversized socket metadata before reserving or storing a block", async () => {
  const { client, blobStorage, broadcastCursor } = await routeFixture();
  const file = plan();
  const exact = mutation(file).encryptedMetadata.padEnd(8192);
  expect(await client.submit(file, exact + " ")).toMatchObject({
    status: "rejected",
    code: "metadata_too_large",
  });
  await json(client.status(file), 404);
  expect(blobStorage.putCiphertext).not.toHaveBeenCalled();
  expect(broadcastCursor).not.toHaveBeenCalled();
  expect(await client.submit(file, exact)).toMatchObject({ status: "accepted", cursor: 1 });
});

it("replays a matching pre-limit socket receipt without another upload", async () => {
  const { client, sqlite, blobStorage } = await routeFixture();
  const file = plan();
  const saved = await client.submit(file);
  expect(saved).toMatchObject({ status: "accepted" });
  const encryptedMetadata = mutation(file).encryptedMetadata.padEnd(8193);
  const hash = await hashRequest(canonicalMutation({ ...blockMutation(file), encryptedMetadata }));
  sqlite.handle.exec("UPDATE mutation_receipts SET request_hash = ?", hash);
  expect(await client.submit(file, encryptedMetadata)).toEqual(saved);
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

it("rejects damaged bytes before creating an upload or replaying a receipt", async () => {
  const { client, handler, sockets, blobStorage } = await routeFixture();
  const file = plan();
  const frame = await uploadFrame(file, "bad");
  new Uint8Array(frame)[frame.byteLength - 1] ^= 1;
  const parsed = decodeBlockCommit(frame);
  if (parsed.type !== "put_block_commit") throw new Error("invalid fixture");
  for (const attempt of [1, 2]) {
    await handler.handle("socket", parsed);
    expect(sockets.sendSocketMessage).toHaveBeenLastCalledWith(
      "socket",
      expect.objectContaining({
        type: "put_block_commit_result",
        requestId: "bad",
        result: { status: "failed", code: "checksum_mismatch", message: "file transfer failed" },
      }),
    );
    if (attempt === 1) {
      await json(client.status(file), 404);
      expect(await client.submit(file)).toMatchObject({ cursor: 1 });
    }
  }
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

it("delegates fresh socket bytes to checksum-capable storage and releases a rejected reservation", async () => {
  const { client, blobStorage, engine, sqlite, broadcastCursor } = await routeFixture();
  Object.assign(blobStorage, { verifiesPutChecksum: true });
  const local = vi.spyOn(VerifiedBlock, "from");
  const file = plan();
  blobStorage.putCiphertext.mockResolvedValueOnce("checksum_mismatch");
  try {
    expect(await client.submit(file)).toMatchObject({
      status: "failed",
      code: "checksum_mismatch",
    });
    expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
    expect(sqlite.unitOfWork.stores.objects.nextWriteAt()).toBeNull();
    expect((await client.status(file)).status).toBe(404);
    expect(broadcastCursor).not.toHaveBeenCalled();
    expect(await client.submit(file)).toMatchObject({ status: "accepted", cursor: 1 });
    expect(local).not.toHaveBeenCalled();
    expect(blobStorage.putCiphertext).toHaveBeenCalledTimes(2);
    expect(blobStorage.download).not.toHaveBeenCalled();
    expect(engine.vault.storageStatus().storageUsedBytes).toBe(file.root.sizeBytes);
  } finally {
    local.mockRestore();
  }
});

it("shares 32 slots across sockets and directions without queuing frames or blocking heartbeats", async () => {
  const { client, sockets, handler, blobStorage } = await routeFixture();
  const file = plan();
  await client.submit(file);
  const upload = barrier();
  blobStorage.putCiphertext.mockImplementationOnce(async () => {
    await upload.wait();
    return "stored";
  });
  const pending = client.submit(plan());
  await upload.started;
  const cancelled = vi.fn();
  blobStorage.download.mockImplementation(async () => new ReadableStream({ cancel: cancelled }));
  const queue = vi.fn();
  const reads = Array.from({ length: 31 }, () => handler.enqueue("reader", get(file), queue));
  try {
    await vi.waitFor(() => expect(blobStorage.download).toHaveBeenCalledTimes(31));
    const busy = { code: "transfer_busy", retryable: true, message: "file transfer failed" };
    expect(await client.submit(plan())).toEqual({ status: "failed", ...busy });
    const read = get(file);
    await handler.enqueue("other", read, queue);
    expect(sockets.sendSocketMessage).toHaveBeenLastCalledWith("other", {
      type: "get_object_failed",
      requestId: read.requestId,
      ...busy,
    });
    expect(queue).not.toHaveBeenCalled();
    await handler.handle("other", { type: "heartbeat", requestId: "ping" });
    expect(sockets.sendSocketMessage).toHaveBeenLastCalledWith("other", {
      type: "heartbeat_ack",
      requestId: "ping",
    });
    const secondVault = await routeFixture();
    expect(await secondVault.client.submit(plan())).toMatchObject({ cursor: 1 });
  } finally {
    handler.handleDisconnect("reader");
    upload.resume();
    await Promise.all(reads);
  }
  expect(cancelled).toHaveBeenCalledTimes(31);
  expect(sockets.sendSocketBinary).not.toHaveBeenCalled();
  expect(await pending).toMatchObject({ cursor: 2 });
  expect(await client.submit(plan())).toMatchObject({ cursor: 3 });
});

it("counts outstanding sends until the socket flushes", async () => {
  const { client, handler, sockets, blobStorage } = await routeFixture();
  const file = plan();
  await client.submit(file);
  const gate = barrier();
  blobStorage.download.mockImplementation(async () => new Response(file.root.bytes).body);
  vi.mocked(sockets.sendSocketBinary).mockImplementation(async () => {
    await gate.wait();
    return true;
  });
  const sends = Array.from({ length: 32 }, () => handler.handle("reader", get(file)));
  try {
    await vi.waitFor(() => expect(sockets.sendSocketBinary).toHaveBeenCalledTimes(32));
    expect(await client.submit(plan())).toMatchObject({ code: "transfer_busy", retryable: true });
  } finally {
    gate.resume();
    await Promise.all(sends);
  }
  expect(await client.submit(plan())).toMatchObject({ cursor: 2 });
});

it("replays exactly one receipt if the writer disconnects after dispatch and loses the acknowledgement", async () => {
  const { handler, sockets, blobStorage, client, broadcastCursor } = await routeFixture();
  const input = plan();
  const frame = decodeBlockCommit(await uploadFrame(input, "lost"));
  if (frame.type !== "put_block_commit") throw new Error("invalid fixture");
  const gate = barrier();
  blobStorage.putCiphertext.mockImplementationOnce(async () => {
    await gate.wait();
    return "stored";
  });
  const pending = handler.handle("lost", frame);
  await gate.started;
  handler.handleDisconnect("lost");
  vi.mocked(sockets.readSocketSession).mockReturnValueOnce(null);
  gate.resume();
  await pending;
  expect(sockets.sendSocketMessage).not.toHaveBeenCalled();
  expect(broadcastCursor).toHaveBeenCalledExactlyOnceWith(1);
  expect(await client.submit(input)).toMatchObject({ status: "accepted", revision: 1, cursor: 1 });
  expect(broadcastCursor).toHaveBeenCalledOnce();
  expect(blobStorage.putCiphertext).toHaveBeenCalledOnce();
});

it.each([-1, 1])("never forwards a partial or oversized object (size delta %s)", async (delta) => {
  const { client, sockets, handler, blobStorage } = await routeFixture();
  const file = plan();
  await client.submit(file);
  blobStorage.download.mockResolvedValue(
    new Response(new Uint8Array(file.root.sizeBytes + delta)).body,
  );
  await handler.handle("socket", get(file));
  expect(sockets.sendSocketBinary).not.toHaveBeenCalled();
  expect(sockets.sendSocketMessage).toHaveBeenLastCalledWith(
    "socket",
    expect.objectContaining({ type: "get_object_failed", code: "size_mismatch" }),
  );
});

it("stops a stalled body and checks current credentials again before sending any bytes", async () => {
  const { client, sockets, handler, blobStorage } = await routeFixture();
  const file = plan();
  await client.submit(file);
  vi.useFakeTimers();
  const cancelled = vi.fn();
  blobStorage.download.mockResolvedValueOnce(new ReadableStream({ cancel: cancelled }));
  const stalled = handler.handle("socket", get(file));
  await vi.advanceTimersByTimeAsync(30_000);
  await stalled;
  expect(cancelled).toHaveBeenCalledOnce();
  blobStorage.download.mockImplementationOnce(async () => {
    vi.mocked(sockets.readSocketSession).mockReturnValue(
      testSocketSession({ ...author, authExpiresAt: 1 }),
    );
    return new Response(file.root.bytes).body;
  });
  await handler.handle("socket", get(file));
  expect(sockets.closeSocket).toHaveBeenCalledWith("socket", 1012, "refresh sync credentials");
  expect(sockets.sendSocketBinary).not.toHaveBeenCalled();
});

it("parses the encrypted envelope once per binary upload and JSON commit", async () => {
  const { client, handler, sockets } = await routeFixture();
  const file = plan();
  const item = mutation(file);
  const { encryptedMetadata } = item;
  using parse = vi.spyOn(JSON, "parse");
  expect(await client.submit(file, encryptedMetadata)).toMatchObject({ status: "accepted" });
  const count = () => parse.mock.calls.filter(([value]) => value === encryptedMetadata).length;
  expect(count()).toBe(1);

  const message = decodeSocketMessage(
    JSON.stringify({ type: "commit_mutations", requestId: "replay", mutations: [item] }),
  );
  if (message.type !== "commit_mutations") throw new Error("invalid fixture");
  await handler.enqueue("socket", message, (run) => run());
  expect(sockets.sendSocketMessage).toHaveBeenLastCalledWith(
    "socket",
    expect.objectContaining({
      type: "commit_mutations_committed",
      results: [expect.objectContaining({ status: "accepted" })],
    }),
  );
  expect(count()).toBe(2);
});

it("revalidates copies of decoded mutations and protects their nested references", async () => {
  const { engine, client } = await routeFixture();
  const file = plan();
  const parsed = decodeBlockCommit(await uploadFrame(file, id()));
  if (parsed.type !== "put_block_commit") throw new Error("invalid fixture");
  const { mutation } = parsed;
  expect(Reflect.set(mutation, "encryptedMetadata", "invalid")).toBe(false);
  expect(Reflect.set(mutation.contentRef!, "rootId", id())).toBe(false);
  const copy = Object.freeze({ ...mutation, encryptedMetadata: "invalid" });
  await expect(engine.entries.commitV3(author, { mutations: [copy] })).rejects.toThrow(
    "invalid_mutations",
  );
  expect(await json(client.status(file), 404)).toMatchObject({ error: "upload_not_found" });
});
