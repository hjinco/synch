import { isSyncPausedError } from "../../../../src/transport/sync-pause";
import { describe, expect, it, vi } from "bun:test";

import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { SyncBlobClient } from "../../../../src/transport/transfer/blob-client";
import { SyncAuthorizedRequestClient, type AuthorizedRequests } from "@synch/sync-transport/access";

describe("SyncBlobClient HTTP", () => {
  it("rejects missing and detached download bodies", async () => {
    const detached = new ArrayBuffer(1);
    structuredClone(detached, { transfer: [detached] });
    const request = vi.fn<AuthorizedRequests["request"]>()
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: detached })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: new ArrayBuffer(2) });
    const client = new SyncBlobClient({ request });
    await expect(client.downloadBlob("v", "missing")).rejects.toThrow("ArrayBuffer body");
    await expect(client.downloadBlob("v", "detached")).rejects.toBeInstanceOf(TypeError);
    await expect(client.downloadBlob("v", "valid")).resolves.toHaveLength(2);
  });

  it("checks v2 body size before handing it off or parsing errors", async () => {
    const parse = vi.fn();
    const request = vi.fn<AuthorizedRequests["request"]>()
      .mockResolvedValueOnce({ status: 200, arrayBuffer: new ArrayBuffer(33) })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: new ArrayBuffer(34) })
      .mockResolvedValue({ status: 500, arrayBuffer: new ArrayBuffer(128 * 1024 + 1), get json() { return parse(); } });
    const client = new SyncBlobClient({ request });
    await expect(client.downloadBlob("v", "exact", undefined, 33)).resolves.toHaveLength(33);
    await expect(client.downloadBlob("v", "over", undefined, 33)).rejects.toThrow("oversized");
    await expect(client.downloadBlob("v", "error", undefined, 33)).rejects.toMatchObject({ status: 500 });
    await expect(client.uploadBlob("v", "error", new Uint8Array(1))).rejects.toMatchObject({ status: 500 });
    expect(parse).not.toHaveBeenCalled();
  });

  it("passes duplicate status to the runtime for both directions", async () => {
    const client = createBlobClient([], { status: 409 });
    await expect(client.uploadBlob("v", "b", new Uint8Array(1))).rejects.toMatchObject({ status: 409 });
    await expect(client.downloadBlob("v", "b")).rejects.toMatchObject({ status: 409 });
  });

  it("does not truncate invalid HTTP statuses into success codes", async () => {
    const status = 65536 + 200;
    const client = createBlobClient([], { status, arrayBuffer: new ArrayBuffer(1) });
    await expect(client.uploadBlob("v", "b", new Uint8Array(1))).rejects.toMatchObject({ status });
    await expect(client.downloadBlob("v", "b")).rejects.toMatchObject({ status });
  });

  it.each(["upload", "download"] as const)("preserves the server pause code on %s errors", async direction => {
    const client = new SyncBlobClient(new SyncAuthorizedRequestClient({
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

  it.each(["upload", "download"] as const)("rechecks selection on %s authorization retry", async direction => {
    const request = vi.fn(async () => ({ status: 401 }));
    const client = new SyncBlobClient(new SyncAuthorizedRequestClient({
      getApiBaseUrl: () => "https://sync.example",
      getSyncToken: async () => ({ token: "token", expiresAt: 1000, vaultId: "v", localVaultId: "l" }),
      invalidateSyncToken() {},
      httpClient: { request },
    }));
    const check = () => { if (request.mock.calls.length) throw new Error("rules changed"); };
    await expect(direction === "upload"
      ? client.uploadBlob("v", "b", new Uint8Array(1), check)
      : client.downloadBlob("v", "b", check)).rejects.toThrow("rules changed");
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(["upload", "download"] as const)(
    "refreshes authorization for a %s without changing the blob request",
    async (operation) => {
      const requests: HttpRequestInput[] = [];
      const bytes = new Uint8Array([1, 2, 3]);
      let token = "expired-token";
      const invalidateSyncToken = vi.fn(() => { token = "fresh-token"; });
      const client = new SyncBlobClient(new SyncAuthorizedRequestClient({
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

  return new SyncBlobClient(requestClient);
}

describe("v3 HTTP adapter", () => {
  const path = "/v1/sync/transfers/00000000-0000-4000-8000-000000000001";
  const headers = { "x-synch-cipher-bytes": "32", "x-synch-root-kind": "block" };
  const put = { path, method: "PUT", headers } as const;

  it("preserves the body and headers on credential refresh and rechecks before each attempt", async () => {
    const calls: HttpRequestInput[] = [];
    const before = vi.fn();
    let token = "first";
    const client = new SyncBlobClient(new SyncAuthorizedRequestClient({
      getApiBaseUrl: () => "https://sync.example",
      getSyncToken: async () => ({ token, expiresAt: 1_000, vaultId: "v", localVaultId: "l" }),
      invalidateSyncToken: () => { token = "next"; },
      httpClient: { request: async input => {
        calls.push(input);
        return calls.length === 1 ? { status: 401 } : { status: 202, json: { phase: "open" } };
      } },
    }));
    const bytes = new Uint8Array(32);
    await expect(client.transferV3(put, bytes, before)).resolves.toEqual({ status: 202, json: { phase: "open" } });
    expect(before).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["first", "next"].map(value => ({
      url: "https://sync.example" + path, method: "PUT", body: bytes.buffer,
      headers: { ...headers, authorization: "Bearer " + value },
    })));
  });

  it.each([200, 202, 404])("checks the control limit before parsing HTTP %i JSON", async status => {
    const parse = vi.fn(() => ({ error: "upload_not_found" }));
    const response = (size: number) => ({
      status,
      arrayBuffer: new ArrayBuffer(size),
      get json() { return parse(); },
    });
    const limit = 128 * 1024;
    const request = vi.fn<AuthorizedRequests["request"]>()
      .mockResolvedValueOnce(response(limit + 1))
      .mockResolvedValueOnce(response(limit));
    const client = new SyncBlobClient({ request });
    const input = status === 404 ? { method: "GET" as const, path, headers, downloadLimit: 32 } : put;
    const send = () => client.transferV3(input, undefined, vi.fn());
    await expect(send()).rejects.toThrow("exceeds its bound");
    expect(parse).not.toHaveBeenCalled();
    if (status === 404) await expect(send()).rejects.toMatchObject({ status, code: "upload_not_found" });
    else await expect(send()).resolves.toMatchObject({ status });
    expect(parse).toHaveBeenCalledOnce();
  });

  it("keeps bodyless writes, JSON and ciphertext separate and reports server errors once", async () => {
    const buffer = new ArrayBuffer(32);
    const request = vi.fn<AuthorizedRequests["request"]>()
      .mockResolvedValueOnce({ status: 200, json: { phase: "sealed" } })
      .mockResolvedValueOnce({ status: 200, json: { nextBatch: 1 } })
      .mockResolvedValueOnce({ status: 204 })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: buffer })
      .mockResolvedValueOnce({ status: 200, arrayBuffer: new ArrayBuffer(33) })
      .mockResolvedValueOnce({ status: 404, json: { error: "upload_not_found" } });
    const client = new SyncBlobClient({ request });
    const before = vi.fn();
    await client.transferV3(put, undefined, before);
    expect(request.mock.calls[0][0].body).toBeUndefined();
    const json = JSON.stringify({ children: [] });
    await client.transferV3({ ...put, json }, undefined, before);
    expect(request.mock.calls[1][0].body).toBe(json);
    await expect(client.transferV3({ ...put, method: "DELETE" }, undefined, before)).resolves.toEqual({ status: 204 });
    const get = { method: "GET", path: "/v1/sync/roots/r/objects/r", headers: {}, downloadLimit: 32 } as const;
    const reply = await client.transferV3(get, undefined, before);
    expect(reply.bytes?.buffer).toBe(buffer);
    await expect(client.transferV3(get, undefined, before)).rejects.toThrow("Invalid transfer download body");
    await expect(client.transferV3(put, undefined, before)).rejects.toMatchObject({ status: 404, code: "upload_not_found" });
    expect(request).toHaveBeenCalledTimes(6);
  });
});
