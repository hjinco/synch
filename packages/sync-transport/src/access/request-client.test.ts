import { describe, expect, it, vi } from "bun:test";
import type { HttpRequestInput, HttpResponseLike } from "../http/request";
import type { SyncTokenResponse } from "./token";
import { createSyncAccess, SyncAuthorizedRequestClient } from "./request-client";

const unauthorized = {
  status: 401,
  json: { error: "unauthorized", message: "sync token expired" },
};

function setup(responses: HttpResponseLike[]) {
  const requests: HttpRequestInput[] = [];
  const getSyncToken = vi.fn<() => Promise<SyncTokenResponse>>();
  for (const [index] of responses.entries())
    getSyncToken.mockResolvedValueOnce(createToken(`sync-token-${index + 1}`));
  const invalidateSyncToken = vi.fn();
  const client = new SyncAuthorizedRequestClient({
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken,
    invalidateSyncToken,
    httpClient: {
      async request(input) {
        requests.push(input);
        const response = responses[requests.length - 1];
        if (!response) throw new Error("unexpected additional request");
        return response;
      },
    },
  });
  return { client, requests, getSyncToken, invalidateSyncToken };
}

it("bypasses the cached token only for forced refreshes", async () => {
  let cached = createToken("initial");
  const access = createSyncAccess({
    getApiBaseUrl: () => "http://localhost",
    getSyncToken: async () => cached,
    invalidateSyncToken: () => {
      cached = createToken("fresh");
    },
    httpClient: { request: vi.fn() },
  });
  expect((await access.getSyncToken()).token).toBe("initial");
  expect((await access.getSyncToken({ forceRefresh: true })).token).toBe("fresh");
});

describe("SyncAuthorizedRequestClient", () => {
  it("adds the active sync token to sync requests", async () => {
    const { client, requests, invalidateSyncToken } = setup([{ status: 200, json: { ok: true } }]);

    const result = await client.request({
      path: "/v1/vaults/vault-1/blobs/blob-1",
      method: "GET",
    });

    expect(result.status).toBe(200);
    expect(requests[0]).toMatchObject({
      url: "http://127.0.0.1:8787/v1/vaults/vault-1/blobs/blob-1",
      method: "GET",
      headers: { authorization: "Bearer sync-token-1" },
    });
    expect(invalidateSyncToken).not.toHaveBeenCalled();
  });

  it("invalidates the cached token and retries once after a 401", async () => {
    const {
      client,
      requests: capturedRequests,
      getSyncToken,
      invalidateSyncToken,
    } = setup([unauthorized, { status: 200, arrayBuffer: new Uint8Array([1, 2, 3]).buffer }]);

    const result = await client.request({
      path: "/v1/vaults/vault-1/blobs/blob-1",
      method: "PUT",
      headers: { "x-blob-size": "3" },
      body: new Uint8Array([1, 2, 3]).buffer,
    });

    expect(result.status).toBe(200);
    expect(invalidateSyncToken).toHaveBeenCalledTimes(1);
    expect(getSyncToken).toHaveBeenCalledTimes(2);
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]).toMatchObject({
      headers: { authorization: "Bearer sync-token-1", "x-blob-size": "3" },
    });
    expect(capturedRequests[1]).toMatchObject({
      headers: { authorization: "Bearer sync-token-2", "x-blob-size": "3" },
    });
  });

  it("does not retry indefinitely when the refreshed token is also rejected", async () => {
    const { client, getSyncToken, invalidateSyncToken } = setup([unauthorized, unauthorized]);

    const result = await client.request({ path: "/v1/vaults/vault-1/blobs/blob-1" });

    expect(result.status).toBe(401);
    expect(invalidateSyncToken).toHaveBeenCalledTimes(1);
    expect(getSyncToken).toHaveBeenCalledTimes(2);
  });
});

function createToken(token: string): SyncTokenResponse {
  return { token, expiresAt: 1_000, vaultId: "vault-1", localVaultId: "local-vault-1" };
}
