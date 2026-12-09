import { FileTransferLog } from "../../diagnostics/file-transfer";
import { InMemorySyncDiagnostics } from "../../diagnostics/in-memory";
import { isSyncPausedError } from "../sync-pause";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { SyncBlobClient } from "./blob-client";
import { createDeferred } from "../../test-support/clock/deferred";
import { SyncAuthorizedRequestClient, type AuthorizedRequests } from "@synch/sync-transport/access";

function trackedClient(requests: AuthorizedRequests) {
  const client = new SyncBlobClient(requests);
  onTestFinished(() => client.dispose());
  return client;
}

describe("SyncBlobClient", () => {
  it("closes both queues synchronously and joins admitted HTTP requests", async () => {
    const release = createDeferred<HttpResponseLike>();
    const request = vi.fn(() => release.promise);
    const client = trackedClient({ request });
    const jobs = Array.from({ length: 9 }, (_, i) => client.downloadBlob("v", String(i)));
    const results = Promise.allSettled(jobs);
    const upload = client.uploadBlob("v", "up", new Uint8Array(1));
    const closing = client.dispose();
    expect(client.dispose()).toBe(closing);
    const drained = vi.fn();
    void closing.then(drained);
    try {
      await expect(jobs[8]).rejects.toThrow("closed");
      await expect(client.downloadBlob("v", "late")).rejects.toThrow("closed");
      expect(request).toHaveBeenCalledTimes(9);
      expect(drained).not.toHaveBeenCalled();
    } finally {
      release.resolve({ status: 200, arrayBuffer: new ArrayBuffer(1) });
    }
    await closing;
    await upload;
    expect((await results).map(result => result.status)).toEqual([...Array(8).fill("fulfilled"), "rejected"]);
    expect(drained).toHaveBeenCalledOnce();
  });

  it("lets a result handler close the queue before the next request starts", async () => {
    const first = createDeferred<HttpResponseLike>();
    const rest = createDeferred<HttpResponseLike>();
    const request = vi.fn(() => rest.promise).mockImplementationOnce(() => first.promise);
    const client = trackedClient({ request });
    const jobs = Array.from({ length: 9 }, (_, i) => client.uploadBlob("v", String(i), new Uint8Array(1)));
    const closing = jobs[0]!.then(() => client.dispose());
    const rejected = expect(jobs[8]).rejects.toThrow("closed");
    first.resolve({ status: 201 });
    try {
      await rejected;
      expect(request).toHaveBeenCalledTimes(8);
    } finally {
      rest.resolve({ status: 201 });
    }
    await closing;
    await Promise.all(jobs.slice(0, 8));
  });

  it.each([
    { reason: { name: "TimeoutError" }, reduced: true },
    { reason: { code: "ETIMEDOUT" }, reduced: true },
    { reason: { code: "ESOCKETTIMEDOUT" }, reduced: true },
    { reason: { status: 401 }, reduced: false },
    { reason: { status: 413 }, reduced: false },
    { reason: new SyntaxError("invalid JSON"), reduced: false },
    { reason: null, reduced: false },
  ])("preserves the original rejection and applies its transfer limit ($reason)", async ({ reason, reduced }) => {
    const pending = Array.from({ length: 9 }, () => createDeferred<HttpResponseLike>());
    let started = 0;
    const client = trackedClient({ request: () => pending[started++]!.promise });
    const jobs = pending.map((_, id) => client.downloadBlob("v", String(id)));
    const response = { status: 200, arrayBuffer: new ArrayBuffer(1) };
    try {
      pending[0]!.reject(reason);
      await expect(jobs[0]).rejects.toBe(reason);
      // Four downloads remain active. Only an unreduced lane can start the ninth.
      for (const id of [1, 2, 3]) pending[id]!.resolve(response);
      await Promise.all(jobs.slice(1, 4));
      expect(started).toBe(reduced ? 8 : 9);
    } finally {
      for (const job of pending) job.resolve(response);
      await Promise.allSettled(jobs);
    }
  });

  it("marks invalid download bodies as failed and continues serving the queue", async () => {
    const detached = new ArrayBuffer(1);
    structuredClone(detached, { transfer: [detached] });
    const request = vi.fn<AuthorizedRequests["request"]>()
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: detached })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: new ArrayBuffer(2) });
    const client = trackedClient({ request });
    const log = new FileTransferLog(new InMemorySyncDiagnostics("test"), "download", "note.md", 2);
    const end = vi.spyOn(log, "end");
    await expect(client.downloadBlob("v", "missing", log)).rejects.toThrow("ArrayBuffer body");
    await expect(client.downloadBlob("v", "detached", log)).rejects.toBeInstanceOf(TypeError);
    await expect(client.downloadBlob("v", "valid", log)).resolves.toHaveLength(2);
    expect(end.mock.calls).toEqual([["download", false], ["download", false], ["download", true]]);
  });

  it("accepts duplicate uploads but rejects that status for downloads", async () => {
    const client = createBlobClient([], { status: 409 });
    await expect(client.uploadBlob("v", "b", new Uint8Array(1))).resolves.toBeUndefined();
    await expect(client.downloadBlob("v", "b")).rejects.toMatchObject({ status: 409 });
  });

  it("does not truncate invalid HTTP statuses into success codes in Wasm", async () => {
    const status = 65536 + 200;
    const client = createBlobClient([], { status, arrayBuffer: new ArrayBuffer(1) });
    await expect(client.uploadBlob("v", "b", new Uint8Array(1))).rejects.toMatchObject({ status });
    await expect(client.downloadBlob("v", "b")).rejects.toMatchObject({ status });
  });

  it.each(["upload", "download"] as const)("preserves the server pause code on %s errors", async direction => {
    const client = trackedClient(new SyncAuthorizedRequestClient({
      getApiBaseUrl: () => "https://sync.example",
      getSyncToken: async () => ({ token: "token", expiresAt: 1_000, vaultId: "v", localVaultId: "l" }),
      invalidateSyncToken: () => {},
      httpClient: { request: async () => ({ status: 503, json: { error: "sync_paused", message: "paused" } }) },
    }));
    const operation = direction === "upload" ? client.uploadBlob("v", "b", new Uint8Array([1])) : client.downloadBlob("v", "b");
    const error = await operation.catch(error => error);
    expect(error).toMatchObject({ status: 503, code: "sync_paused" });
    expect(isSyncPausedError(error)).toBe(true);
  });

  it.each(["upload", "download"] as const)(
    "applies overload backoff to real %s requests and preserves the HTTP error", async direction => {
      const pending: Array<(response: HttpResponseLike) => void> = [];
      const client = trackedClient(new SyncAuthorizedRequestClient({
        getApiBaseUrl: () => "https://sync.example",
        getSyncToken: async () => ({ token: "token", expiresAt: 1_000, vaultId: "v", localVaultId: "l" }),
        invalidateSyncToken: () => {},
        httpClient: {
          request: async () => await new Promise<HttpResponseLike>(resolve => pending.push(resolve)),
        },
      }));
      const bytes = new Uint8Array([1]);
      const logs = new InMemorySyncDiagnostics("test");
      const jobs = Array.from({ length: 9 }, (_, i) => {
        const id = String(i);
        const transfer = new FileTransferLog(logs, direction, id, 1);
        return direction === "upload"
          ? client.uploadBlob("v", id, bytes, transfer)
          : client.downloadBlob("v", id, transfer);
      });
      const results = Promise.allSettled(jobs);
      await vi.waitFor(() => expect(pending).toHaveLength(8));
      expect(logs.getSnapshot().text).not.toContain('path="8"');
      pending[0]!({ status: 503, json: { message: "busy" } });
      await expect(jobs[0]).rejects.toMatchObject({ status: 503, message: "busy" });
      for (const id of [1, 2, 3]) pending[id]!({ status: 200, arrayBuffer: bytes.buffer });
      // Four remain active at the reduced limit; the ninth must stay queued.
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      expect(pending).toHaveLength(8);
      pending[4]!({ status: 200, arrayBuffer: bytes.buffer });
      await vi.waitFor(() => expect(pending).toHaveLength(9));
      expect(logs.getSnapshot().text).toContain('status="started" path="8"');
      for (const id of [5, 6, 7, 8]) pending[id]!({ status: 200, arrayBuffer: bytes.buffer });
      expect((await results).map(result => result.status)).toEqual(["rejected", ...Array(8).fill("fulfilled")]);
    },
  );

  it.each(["upload", "download"] as const)("checks selection on queued %s requests and authorization retries", async direction => {
    const pending: Array<(response: HttpResponseLike) => void> = [];
    const client = trackedClient(new SyncAuthorizedRequestClient({
      getApiBaseUrl: () => "https://sync.example",
      getSyncToken: async () => ({ token: "token", expiresAt: 1000, vaultId: "v", localVaultId: "l" }),
      invalidateSyncToken: () => {},
      httpClient: { request: async () => new Promise<HttpResponseLike>((resolve) => pending.push(resolve)) },
    }));
    let included = true;
    const checkSelection = () => { if (!included) throw new Error("rules changed"); };
    const results = Promise.allSettled(Array.from({ length: 10 }, (_, i) => direction === "upload"
      ? client.uploadBlob("v", String(i), new Uint8Array([1]), undefined, checkSelection)
      : client.downloadBlob("v", String(i), undefined, checkSelection)));
    await vi.waitFor(() => expect(pending).toHaveLength(8));
    included = false;
    pending.forEach((finish, i) => finish(i === 0 ? { status: 401 } : { status: 200, arrayBuffer: new ArrayBuffer(1) }));
    expect((await results).filter((job) => job.status === "rejected")).toHaveLength(3);
    expect(pending).toHaveLength(8);
  });

  it.each(["upload", "download"] as const)(
    "refreshes authorization for a %s without changing the blob request",
    async (operation) => {
      const requests: HttpRequestInput[] = [];
      const bytes = new Uint8Array([1, 2, 3]);
      let token = "expired-token";
      const invalidateSyncToken = vi.fn(() => { token = "fresh-token"; });
      const client = trackedClient(new SyncAuthorizedRequestClient({
        getApiBaseUrl: () => "https://sync.example/",
        getSyncToken: async () => ({
          token,
          expiresAt: 1_000,
          vaultId: "vault/1",
          localVaultId: "local-1",
        }),
        invalidateSyncToken,
        httpClient: {
          async request(input) {
            requests.push(input);
            return requests.length === 1
              ? { status: 401 }
              : { status: 200, arrayBuffer: bytes.buffer };
          },
        },
      }));

      if (operation === "upload") {
        await client.uploadBlob("vault/1", "blob?1", bytes);
        for (const request of requests) {
          expect(request.body).toBe(bytes.buffer);
          expect(request.headers?.["x-blob-size"]).toBe("3");
        }
      } else {
        await expect(client.downloadBlob("vault/1", "blob?1")).resolves.toEqual(bytes);
      }

      expect(requests).toHaveLength(2);
      expect(invalidateSyncToken).toHaveBeenCalledTimes(1);
      for (const request of requests) {
        expect(request.url).toBe("https://sync.example/v1/vaults/vault%2F1/blobs/blob%3F1");
        expect(request.method).toBe(operation === "upload" ? "PUT" : "GET");
      }
      expect(requests.map((request) => request.headers?.authorization))
        .toEqual(["Bearer expired-token", "Bearer fresh-token"]);
    },
  );

  it("reads the download buffer once and reuses it for the returned bytes", async () => {
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    let reads = 0;
    const client = createBlobClient([], {
      status: 200,
      get arrayBuffer() {
        reads++;
        return buffer;
      },
    });

    const bytes = await client.downloadBlob("vault-1", "blob-1");

    expect(reads).toBe(1);
    expect(bytes.buffer).toBe(buffer);
  });

  it("passes a full-buffer payload without making an upload copy", async () => {
    const requests: HttpRequestInput[] = [];
    const client = createBlobClient(requests);
    const bytes = new Uint8Array([1, 2, 3]);

    await client.uploadBlob(
      "vault-1",
      "blob-1",
      bytes,
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toBe(bytes.buffer);
  });

  it("copies a view that does not cover its backing buffer", async () => {
    const requests: HttpRequestInput[] = [];
    const client = createBlobClient(requests);
    const backing = new Uint8Array([0, 1, 2, 3]);
    const bytes = backing.subarray(1, 3);

    await client.uploadBlob(
      "vault-1",
      "blob-1",
      bytes,
    );

    const body = requests[0]?.body;
    expect(body).toBeInstanceOf(ArrayBuffer);
    expect(body).not.toBe(backing.buffer);
    expect([...new Uint8Array(body as ArrayBuffer)]).toEqual([1, 2]);
  });
});

function createBlobClient(requests: HttpRequestInput[], response: HttpResponseLike = { status: 201 }): SyncBlobClient {
  const requestClient = new SyncAuthorizedRequestClient({
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => ({
      token: "sync-token",
      expiresAt: 1_000,
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    }),
    invalidateSyncToken: () => {},
    httpClient: {
      async request(input): Promise<HttpResponseLike> {
        requests.push(input);
        return response;
      },
    },
  });

  return trackedClient(requestClient);
}
