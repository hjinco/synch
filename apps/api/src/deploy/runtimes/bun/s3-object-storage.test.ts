import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { S3BlobObjectStorage, s3DeleteResultErrorKeys } from "./s3-object-storage";

describe("S3BlobObjectStorage.upload", () => {
  function storage() {
    return new S3BlobObjectStorage({
      endpoint: "http://localhost:9000",
      bucket: "test",
      accessKeyId: "test",
      secretAccessKey: "test",
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([2, 4])("does not send a %i-byte body when 3 bytes were declared", async (size) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const body = new Response(new Uint8Array(size)).body!;
    await expect(storage().upload("vault/blob", body, 3)).resolves.toEqual({
      size: 0,
      sizeMismatch: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the verified bytes unchanged in a single PUT", async () => {
    const fetchMock = vi.fn(async (request: Request) => {
      expect(request.method).toBe("PUT");
      expect(request.url).toBe("http://localhost:9000/test/vault/blob");
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
      return new Response(null);
    });
    vi.stubGlobal("fetch", fetchMock);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0, 128]));
        controller.enqueue(new Uint8Array([255]));
        controller.close();
      },
    });
    await expect(storage().upload("vault/blob", body, 3)).resolves.toEqual({
      size: 3,
      sizeMismatch: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("settles an interrupted input without issuing an S3 upload", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = new Error("connection reset");
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.error(error);
      },
    });
    await expect(storage().upload("vault/blob", body, 3)).rejects.toBe(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("S3BlobObjectStorage", () => {
  it("rejects traversal keys before issuing a request", async () => {
    const storage = new S3BlobObjectStorage({
      endpoint: "http://localhost:9000",
      bucket: "test",
      accessKeyId: "test",
      secretAccessKey: "test",
    });
    await expect(storage.download("vault-1/../vault-2/blob-secret")).rejects.toThrow(
      /must not contain "\." or "\.\." segments/,
    );
  });

  it("extracts failed keys from a DeleteObjects result", () => {
    expect(
      s3DeleteResultErrorKeys(
        `<DeleteResult>
					<Deleted><Key>vault-1/ok</Key></Deleted>
					<Error><Key>vault-1/failed</Key><Code>AccessDenied</Code></Error>
					<Error><Key>vault-1/also-failed</Key><Code>InternalError</Code></Error>
				</DeleteResult>`,
      ),
    ).toEqual(["vault-1/failed", "vault-1/also-failed"]);
  });

  it("sends the request body checksum for bulk deletes", async () => {
    const fetchMock = vi.fn(async (request: Request) => {
      const body = await request.text();
      expect(request.headers.get("content-md5")).toBe(
        createHash("md5").update(body).digest("base64"),
      );
      return new Response("<DeleteResult />");
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const storage = new S3BlobObjectStorage({
        endpoint: "http://localhost:9000",
        bucket: "test",
        accessKeyId: "test",
        secretAccessKey: "test",
      });
      await expect(storage.deleteMany(["vault-1/blob-1"])).resolves.toEqual({
        failedKeys: [],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("S3 v3 PUT", () => {
  afterEach(() => vi.unstubAllGlobals());
  const storage = new S3BlobObjectStorage({
    endpoint: "https://storage.example",
    bucket: "test",
    accessKeyId: "id",
    secretAccessKey: "secret",
  });
  const bytes = new Uint8Array([0, 129, 255]);
  const checksum = new Uint8Array(createHash("sha256").update(bytes).digest());

  it.each([
    { payload: bytes.slice(0, 2), error: "size_mismatch" },
    { payload: new Uint8Array([0, 129, 255, 0]), error: "size_mismatch" },
    { payload: new Uint8Array(3), error: "checksum_mismatch" },
  ])("never finishes an invalid streamed PUT ($error, $payload)", async ({ payload, error }) => {
    const seen: number[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      const reader = request.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        seen.push(...value);
      }
      return new Response(null);
    });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of payload) c.enqueue(Uint8Array.of(b));
        c.close();
      },
    });
    const upload = storage.openCiphertext(body);
    try {
      await expect(upload.prepare("key", bytes.length, checksum)).rejects.toThrow(error);
      expect(Uint8Array.from(seen)).toEqual(payload.slice(0, 2));
    } finally {
      upload.close();
    }
    expect(body.locked).toBe(false);
  });

  it.each(["reject", "abort", "stall"])(
    "cleans up if S3 or the client stops during a prefix (%s)",
    async (mode) => {
      vi.useFakeTimers();
      const started = Promise.withResolvers<void>();
      const controller = new AbortController();
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes.slice(0, 1));
        },
        cancel,
      });
      vi.stubGlobal("fetch", async (request: Request, init: RequestInit) => {
        await request.body!.getReader().read();
        started.resolve();
        if (mode === "reject") return new Response(null, { status: 403 });
        return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
        );
      });
      const upload = storage.openCiphertext(body, controller.signal);
      try {
        const error = {
          reject: "object_write_failed",
          abort: "upload_cancelled",
          stall: "storage_timeout",
        }[mode];
        const prepared = upload.prepare("key", bytes.length, checksum);
        await started.promise;
        if (mode === "abort") controller.abort();
        if (mode === "stall") vi.advanceTimersByTime(30001);
        await expect(prepared).rejects.toThrow(error);
      } finally {
        upload.close();
        vi.useRealTimers();
      }
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    },
  );

  it("allows a slow but steadily progressing PUT beyond one minute", async () => {
    vi.useFakeTimers();
    const prefix = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    vi.stubGlobal("fetch", async (request: Request) => {
      const reader = request.body!.getReader();
      for (const part of prefix) {
        await reader.read();
        part.resolve();
      }
      while (!(await reader.read()).done) continue;
      return new Response(null);
    });
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const upload = storage.openCiphertext(
      new ReadableStream({
        start(c) {
          source = c;
        },
      }),
    );
    try {
      const ready = upload.prepare("key", bytes.length, checksum);
      for (let i = 0; i < prefix.length; i++) {
        vi.advanceTimersByTime(25000);
        source.enqueue(bytes.subarray(i, i + 1));
        await prefix[i].promise;
      }
      vi.advanceTimersByTime(25000);
      source.enqueue(bytes.subarray(2));
      source.close();
      await ready;
      await expect(upload.put()).resolves.toBe("verify");
    } finally {
      upload.close();
      vi.useRealTimers();
    }
  });

  it("sends a signed checksum and accepts only a matching acknowledgement", async () => {
    const digest = Buffer.from(checksum).toString("base64");
    const send = vi.fn(async (request: Request) => {
      expect(request.method).toBe("PUT");
      expect(request.headers.get("x-amz-checksum-sha256")).toBe(digest);
      expect(request.headers.get("authorization")).toContain("x-amz-checksum-sha256");
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
      return new Response(null, { headers: { "x-amz-checksum-sha256": digest } });
    });
    vi.stubGlobal("fetch", send);
    expect(await storage.putCiphertext("vault/v3/blocks/b/g", bytes, checksum)).toBe("stored");
    send.mockResolvedValueOnce(new Response(null));
    expect(await storage.putCiphertext("vault/v3/blocks/b/g", bytes, checksum)).toBe("verify");
  });

  it("does not retry ambiguous failures and distinguishes a definitive rejection", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", send);
    await expect(storage.putCiphertext("key", bytes, checksum)).rejects.toThrow("503");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await storage.putCiphertext("key", bytes, checksum)).toBe("absent");
  });
});
