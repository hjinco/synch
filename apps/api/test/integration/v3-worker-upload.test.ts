import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { createCommunityApp } from "../../src/deploy/targets/cloudflare-community/worker";
import { StreamedPut } from "../../src/deploy/runtimes/cloudflare/streamed-put";
import { R2BlobObjectStorage } from "../../src/deploy/runtimes/cloudflare/r2-object-storage";
import type { UploadSource } from "../../src/server/modules/sync";
import { createApiRequest } from "../helpers/api-client";
import { issueSyncToken, signUpAndCreateVault } from "../helpers/api";
import {
  batchBody,
  batchHeaders,
  batchTable,
  beginHeaders,
  child,
  id,
  json,
  object,
  plan,
  transferClient,
} from "../helpers/v3-client";

// Keep the real coordinator binding and R2. Observe only the outer Worker
// so an accidental PUT from inside the Durable Object cannot satisfy the test.
async function observedWorker() {
  const { sessionCookie, vaultId } = await signUpAndCreateVault();
  const { token } = await issueSyncToken(sessionCookie, vaultId, id());
  const stub = env.SYNC_COORDINATOR.getByName(vaultId);
  const upload = vi.fn(
    (metadata: Request, source: UploadSource, cancelled: () => Promise<boolean>) =>
      stub.upload(metadata, source, cancelled),
  );
  const put = vi.fn((key: string, body: ReadableStream<Uint8Array>, options: R2PutOptions) =>
    env.SYNC_BLOBS.put(key, body, options),
  );
  const bindings = {
    ...env,
    AUTH_ALLOWED_EMAILS: "test@example.com",
    SYNC_BLOBS: { put } as unknown as R2Bucket,
    SYNC_COORDINATOR: {
      getByName: () => ({ upload, fetch: (request: Request) => stub.fetch(request) }),
    } as unknown as typeof env.SYNC_COORDINATOR,
  };
  const request = createApiRequest(process.env.BETTER_AUTH_URL, async (req) =>
    createCommunityApp(bindings, req).fetch(req),
  );
  return { client: transferClient(request, token), upload, put, vaultId, token, request };
}

it("streams every HTTP ciphertext from the outer Worker and forwards bodyless upload requests", async () => {
  const { client, upload, put, vaultId } = await observedWorker();
  const single = plan(object("block", 256 * 1024 + 33));
  const file = plan(object("manifest"));
  const block = object();
  await json(client.begin(single));
  await json(client.begin(single));
  await json(client.begin(file, "block", 1));
  await json(client.declare(file, [child(block)]));
  await json(client.put(file, block));
  await json(client.put(file, file.root));
  await json(client.seal(file));
  await json(client.batch(plan(), plan()));
  expect(upload).toHaveBeenCalledTimes(6);
  for (const [request] of upload.mock.calls) expect(request.body).toBeNull();
  expect(put).toHaveBeenCalledTimes(5);
  for (const [key, body, options] of put.mock.calls) {
    expect(key.startsWith(vaultId + "/v3/")).toBe(true);
    expect(body).toBeInstanceOf(ReadableStream);
    expect(options.sha256).toHaveLength(32);
    expect((await env.SYNC_BLOBS.head(key))?.checksums.sha256).toBeDefined();
  }
});

it("handles mixed Worker and coordinator versions without trusting a damaged replay or leaking a write pin", async () => {
  const { client, upload, put } = await observedWorker();
  const call = upload.getMockImplementation()!;
  const items = [plan(), plan()];
  await json(client.batch(...items));
  // An old Worker validates during readBlock and has no replay callback.
  upload.mockImplementationOnce((request, source, cancelled) => {
    const legacy = {
      ...source,
      readBlock: (id: string, released: string[]) => source.readBlock(id, released),
    };
    delete legacy.verifyBlock;
    return call(request, legacy, cancelled);
  });
  expect(await json(client.batch(...items))).toMatchObject({
    results: [{ status: "sealed" }, { status: "sealed" }],
  });
  // An old coordinator supplies no checksum capability arguments.
  upload.mockImplementation((request, source, cancelled) =>
    call(
      request,
      {
        ...source,
        readBlock: (id, released) => source.readBlock(id, released),
        put: (id, key, size, checksum) => source.put(id, key, size, checksum),
      },
      cancelled,
    ),
  );
  const body = await batchBody(items);
  body[body.length - 1] ^= 1;
  expect(await json(client.send("transfers/batch", "PUT", body, batchHeaders))).toMatchObject({
    results: [{ status: "sealed" }, { status: "rejected", code: "checksum_mismatch" }],
  });
  expect(put).toHaveBeenCalledTimes(2);
  const file = plan();
  const response = client.send(
    "transfers/" + file.transferId,
    "PUT",
    new Uint8Array(48),
    await beginHeaders(file),
  );
  expect(await json(response, 503)).toMatchObject({ error: "object_write_failed" });
  expect(await json(client.begin(file))).toMatchObject({ phase: "sealed" });
});

it.each([48, 128 * 1024])(
  "lets R2 reject a corrupt %i-byte PUT and retries without a pending write",
  async (size) => {
    const { client, put } = await observedWorker();
    const file = plan(object("block", size));
    const corrupt = file.root.bytes.slice();
    corrupt[size - 1] ^= 1;
    const request = client.send(
      "transfers/" + file.transferId,
      "PUT",
      corrupt,
      await beginHeaders(file),
    );
    expect(await json(request, 400)).toMatchObject({ error: "checksum_mismatch" });
    expect(put).toHaveBeenCalledOnce();
    expect(await env.SYNC_BLOBS.head(put.mock.calls[0][0])).toBeNull();
    expect(await json(client.status(file))).toMatchObject({
      phase: "open",
      root: { state: "missing" },
    });
    expect(await json(client.begin(file))).toMatchObject({ phase: "sealed" });
    expect(put).toHaveBeenCalledTimes(2);
  },
);

it("lets a manifest member correct a bad checksum without losing its declaration", async () => {
  const { client, put } = await observedWorker();
  const file = plan(object("manifest"));
  const block = object();
  await json(client.begin(file, "block", 1));
  await json(client.declare(file, [child(block)]));
  const path = "transfers/" + file.transferId + "/objects/" + block.blobId;
  expect(
    await json(
      client.send(path, "PUT", block.bytes, {
        "x-synch-object-kind": "block",
        "x-synch-cipher-bytes": String(block.sizeBytes),
        "x-synch-cipher-sha256": "0".repeat(64),
      }),
      400,
    ),
  ).toMatchObject({ error: "checksum_mismatch" });
  expect(put).toHaveBeenCalledOnce();
  await json(client.put(file, block));
  await json(client.put(file, file.root));
  expect(await json(client.seal(file))).toMatchObject({ phase: "sealed" });
});

it.each([1, 2] as const)(
  "isolates R2 rejection in SBT%i and verifies replays without rewriting",
  async (version) => {
    const { client, put } = await observedWorker();
    const items = [plan(), plan()];
    const body = await batchBody(items, version);
    const send = () => json(client.send("transfers/batch", "PUT", body, batchHeaders));
    const damaged = {
      results: [{ status: "sealed" }, { status: "rejected", code: "checksum_mismatch" }],
    };
    body[body.length - 1] ^= 1;
    expect(await send()).toMatchObject(damaged);
    expect(put).toHaveBeenCalledTimes(2);
    expect((await client.status(items[1])).status).toBe(404);
    body[body.length - 1] ^= 1;
    expect(await send()).toMatchObject({ results: [{ status: "sealed" }, { status: "sealed" }] });
    body[body.length - 1] ^= 1;
    expect(await send()).toMatchObject(damaged);
    expect(put).toHaveBeenCalledTimes(3);
    expect(await json(client.status(items[1]))).toMatchObject({ phase: "sealed" });
  },
);

it("starts the first R2 write before the second SBT2 body and can retry a short tail", async () => {
  const { client, request, put, token } = await observedWorker();
  const a = plan();
  const b = plan();
  const table = await batchTable([a, b], 2);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(table);
      c.enqueue(a.root.bytes);
    },
  });
  const init = {
    method: "PUT",
    body,
    headers: { ...batchHeaders, authorization: `Bearer ${token}` },
  };
  const pending = request("/v1/sync/transfers/batch", init);
  try {
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
  } finally {
    controller.close();
  }
  expect(await json(pending)).toMatchObject({
    results: [{ status: "sealed" }, { status: "rejected", code: "invalid_batch" }],
  });
  expect((await client.status(b)).status).toBe(404);
  expect(await json(client.streamBatch(a, b))).toMatchObject({
    results: [{ status: "sealed" }, { status: "sealed" }],
  });
  expect(put).toHaveBeenCalledTimes(2);
});

it("unblocks a stalled HTTP body if R2 rejects the prefix before consuming it", async () => {
  const { client, put } = await observedWorker();
  const input = plan(object("block", 128 * 1024));
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(input.root.bytes.subarray(0, 1024));
    },
    cancel,
  });
  put.mockRejectedValueOnce(new Error("R2 unavailable"));
  const response = client.send(
    "transfers/" + input.transferId,
    "PUT",
    body,
    await beginHeaders(input),
  );
  expect(await json(response, 503)).toMatchObject({ error: "object_write_failed" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(await json(client.begin(input))).toMatchObject({ phase: "sealed" });
});

it.each(["abort", "failure", "cancel"])(
  "releases the slot when R2 stops reading a stream (%s)",
  async (scenario) => {
    const { client, request, token, put } = await observedWorker();
    const input = plan(object("block", 128 * 1024));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    put.mockImplementationOnce(async (_key, body) => {
      const reader = body.getReader();
      await reader.read();
      started.resolve();
      if (scenario === "cancel") await reader.cancel();
      if (scenario !== "failure") await release.promise;
      throw new Error("R2 stopped reading");
    });
    const response = request(`/v1/sync/transfers/${input.transferId}`, {
      method: "PUT",
      headers: { authorization: "Bearer " + token, ...(await beginHeaders(input)) },
      body: input.root.bytes,
      signal: controller.signal,
    });
    try {
      await started.promise;
      if (scenario === "abort") controller.abort();
      expect(await json(response, scenario === "abort" ? 409 : 503)).toMatchObject({
        error: scenario === "abort" ? "upload_cancelled" : "object_write_failed",
      });
      expect(await json(client.begin(input))).toMatchObject({ phase: "sealed" });
    } finally {
      release.resolve();
    }
  },
);

it.each(["early", "late"])(
  "treats a cancelled prefix as absent even if the PUT rejection is %s",
  async (timing) => {
    const bytes = object("block", 80 * 1024).bytes;
    const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const failure = Promise.withResolvers<void>();
    const rejected = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const storage = new R2BlobObjectStorage({
      async put(_key: string, body: ReadableStream<Uint8Array>) {
        const reader = body.getReader();
        let read = 0;
        while (read < bytes.length - 1) {
          const part = await reader.read();
          if (part.done) throw new Error("incomplete prefix");
          read += part.value.length;
        }
        await failure.promise;
        await reader.cancel();
        rejected.resolve();
        if (timing === "late") await finish.promise;
        throw new Error("prefix rejected while awaiting authorization");
      },
    } as unknown as R2Bucket);
    const stream = new StreamedPut(storage, "test", bytes.length, checksum);
    try {
      expect(
        await stream.prepare(new Response(bytes).body!, new AbortController().signal),
      ).toBeNull();
      failure.resolve();
      await rejected.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await stream.finish("test", new AbortController().signal)).toBe("absent");
    } finally {
      failure.resolve();
      finish.resolve();
      stream.close();
    }
  },
);

it("bounds inactivity while both the client and R2 are stalled", async () => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const storage = new R2BlobObjectStorage({
    async put(_key: string, body: ReadableStream<Uint8Array>) {
      const reader = body.getReader();
      await reader.read();
      await reader.cancel();
      started.resolve();
      await release.promise;
      throw new Error("late failure");
    },
  } as unknown as R2Bucket);
  const stream = new StreamedPut(storage, "test", 512, new Uint8Array(32));
  try {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(300));
      },
    });
    const pending = stream.prepare(body, new AbortController().signal);
    await started.promise;
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await pending).toBe("storage_timeout");
  } finally {
    release.resolve();
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["abort", "timeout"])(
  "releases a stalled final write before acceptance on %s",
  async (scenario) => {
    vi.useFakeTimers();
    const bytes = object("block", 80 * 1024).bytes;
    const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const release = Promise.withResolvers<void>();
    const storage = new R2BlobObjectStorage({
      async put(_key: string, body: ReadableStream<Uint8Array>) {
        const reader = body.getReader();
        let remaining = bytes.length - 1;
        while (remaining) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("incomplete prefix");
          remaining -= chunk.value.length;
        }
        await release.promise;
        throw new Error("R2 stopped before accepting the tail");
      },
    } as unknown as R2Bucket);
    const stream = new StreamedPut(storage, "test", bytes.length, checksum);
    const controller = new AbortController();
    try {
      expect(await stream.prepare(new Response(bytes).body!, controller.signal)).toBeNull();
      const pending = stream.finish("test", controller.signal);
      if (scenario === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(30_001);
      expect(await pending).toBe("absent");
    } finally {
      release.resolve();
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("keeps a lost R2 reply ambiguous once the last byte has been accepted", async () => {
  const bytes = object("block", 80 * 1024).bytes;
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const storage = new R2BlobObjectStorage({
    async put(_key: string, body: ReadableStream<Uint8Array>) {
      await new Response(body).arrayBuffer();
      throw new Error("acknowledgement lost");
    },
  } as unknown as R2Bucket);
  const stream = new StreamedPut(storage, "test", bytes.length, checksum);
  try {
    expect(
      await stream.prepare(new Response(bytes).body!, new AbortController().signal),
    ).toBeNull();
    await expect(stream.finish("test", new AbortController().signal)).rejects.toThrow(
      "acknowledgement lost",
    );
  } finally {
    stream.close();
  }
});

it("streams a prefix before EOF but cannot finish after DELETE", async () => {
  const { client, put } = await observedWorker();
  const input = plan(object("block", 128 * 1024));
  const path = "transfers/" + input.transferId;
  const headers = await beginHeaders(input);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const response = client.send(path, "PUT", body, headers);
  controller.enqueue(input.root.bytes.subarray(0, 1024));
  try {
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(await json(client.status(input))).toMatchObject({
      phase: "open",
      root: { state: "missing" },
    });
    expect((await client.cancel(input)).status).toBe(204);
  } finally {
    controller.enqueue(input.root.bytes.subarray(1024));
    controller.close();
  }
  expect((await response).status).toBe(409);
  await expect(put.mock.results[0].value).rejects.toBeInstanceOf(Error);
  expect(await env.SYNC_BLOBS.head(put.mock.calls[0][0])).toBeNull();
  const retry = plan();
  expect(await json(client.begin(retry))).toMatchObject({ phase: "sealed" });
  expect(put).toHaveBeenCalledTimes(2);
});

it("checks EOF even after an exact prefix and leaves a clean retry after an interrupted stream", async () => {
  const { client, put } = await observedWorker();
  const input = plan();
  const headers = await beginHeaders(input);
  const path = "transfers/" + input.transferId;
  const oversized = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(input.root.bytes);
      c.enqueue(Uint8Array.of(0));
      c.close();
    },
  });
  expect(await json(client.send(path, "PUT", oversized, headers), 400)).toMatchObject({
    error: "size_mismatch",
  });
  const interrupted = new ReadableStream<Uint8Array>({
    start(c) {
      c.error(new Error("reset"));
    },
  });
  expect(await json(client.send(path, "PUT", interrupted, headers), 409)).toMatchObject({
    error: "upload_cancelled",
  });
  expect(put).not.toHaveBeenCalled();
  expect(await json(client.begin(input))).toMatchObject({ phase: "sealed" });
  expect(put).toHaveBeenCalledOnce();
});

it.each(["block", "batch"])(
  "stops a stalled %s on client abort without waiting for EOF",
  async (kind) => {
    const { client, request, token, put } = await observedWorker();
    const input = plan();
    const batch = kind === "batch";
    const headers = batch
      ? { "content-type": "application/octet-stream" }
      : await beginHeaders(input);
    const path = `/v1/sync/transfers/${batch ? "batch" : input.transferId}`;
    const start = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      { pull: () => start.resolve(), cancel },
      { highWaterMark: 0 },
    );
    const controller = new AbortController();
    const response = request(path, {
      method: "PUT",
      headers: { authorization: "Bearer " + token, ...headers },
      body,
      signal: controller.signal,
    });
    await start.promise;
    controller.abort();
    expect(await json(response, 409)).toMatchObject({ error: "upload_cancelled" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
    expect(await json(client.begin(input))).toMatchObject({ phase: "sealed" });
  },
);

it("removes an aborted retry while its original upload still holds the writer slot", async () => {
  const { upload, request, token } = await observedWorker();
  const input = plan();
  const path = `/v1/sync/transfers/${input.transferId}`;
  const headers = { authorization: "Bearer " + token, ...(await beginHeaders(input)) };
  function stall() {
    const start = Promise.withResolvers<void>();
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>(
      { pull: () => start.resolve() },
      { highWaterMark: 0 },
    );
    const response = request(path, { method: "PUT", headers, body, signal: controller.signal });
    return { start: start.promise, controller, response };
  }
  const a = stall();
  await a.start;
  const b = stall();
  try {
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    b.controller.abort();
    const first = await Promise.race([
      b.response,
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
    expect(first).toBeInstanceOf(Response);
    expect(await json(b.response, 409)).toMatchObject({ error: "upload_cancelled" });
  } finally {
    a.controller.abort();
    await Promise.all([a.response, b.response]);
  }
});
