import { describe, expect, it, vi } from "bun:test";

import type { HttpClient, HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { AuthClient } from "./client";

describe("AuthClient", () => {
  it("retries each auth request on the legacy route when the server lacks /v1/auth", async () => {
    const baseUrl = "https://api.example.com/synch";
    const { client, request } = createClient({
      status: 404,
      json: { error: "not_found", message: "unknown route" },
    });
    async function expectLegacyRequest(path: string, json: unknown, run: () => Promise<unknown>) {
      request.mockResolvedValueOnce({
        status: 404,
        json: { error: "not_found", message: "unknown route" },
      });
      request.mockResolvedValueOnce({ status: 200, json });
      await run();
      expect(request).toHaveBeenCalledTimes(2);
      const [first] = request.mock.calls[0]!;
      expect(first.url).toBe(`${baseUrl}/v1/auth/${path}`);
      expect(request).toHaveBeenNthCalledWith(2, { ...first, url: `${baseUrl}/api/auth/${path}` });
      request.mockClear();
    }

    await expectLegacyRequest(
      "device/code",
      {
        device_code: "device",
        user_code: "user",
        verification_uri: baseUrl,
        verification_uri_complete: baseUrl,
        expires_in: 600,
        interval: 5,
      },
      () => client.startDeviceAuthorization(baseUrl),
    );
    await expectLegacyRequest(
      "device/token",
      {
        access_token: "token",
        expires_in: 3600,
        scope: "sync",
      },
      () => client.pollDeviceAuthorization(baseUrl, "device"),
    );
    await expectLegacyRequest(
      "get-session",
      { user: { id: "id", email: "user@example.com" } },
      () => client.getAuthenticatedUser(baseUrl, "token"),
    );
    await expectLegacyRequest("sign-out", {}, () => client.signOut(baseUrl, "token"));
  });

  it.each([
    { status: 404, json: { error: "user_not_found" } },
    { status: 503, json: { error: "not_found" } },
  ])("returns other errors without retrying ($status, $json.error)", async (response) => {
    const { client, request } = createClient(response);
    await expect(client.startDeviceAuthorization("https://api.example.com")).rejects.toThrow(
      response.json.error,
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("starts device authorization with the host client id", async () => {
    const { client, request } = createClient({
      status: 200,
      json: {
        device_code: "device-code",
        user_code: "USER-CODE",
        verification_uri: "https://example.com/device",
        verification_uri_complete: "https://example.com/device?code=USER-CODE",
        expires_in: 600,
        interval: 5,
      },
    });

    await expect(client.startDeviceAuthorization("https://api.example.com/")).resolves.toEqual({
      deviceCode: "device-code",
      userCode: "USER-CODE",
      verificationUri: "https://example.com/device",
      verificationUriComplete: "https://example.com/device?code=USER-CODE",
      expiresIn: 600,
      interval: 5,
    });
    expect(request).toHaveBeenCalledWith({
      url: "https://api.example.com/v1/auth/device/code",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "synch-cli" }),
    });
  });

  it("surfaces the server error when device authorization is rejected", async () => {
    const { client } = createClient({
      status: 403,
      json: {
        code: "INVALID_ORIGIN",
        message: "Invalid origin",
      },
    });

    await expect(client.startDeviceAuthorization("https://api.example.com")).rejects.toThrow(
      "device authorization failed with status 403: Invalid origin",
    );
  });

  it("reports the status when a rejected device authorization has no error body", async () => {
    const { client } = createClient({ status: 502 });

    await expect(client.startDeviceAuthorization("https://api.example.com")).rejects.toThrow(
      "device authorization failed with status 502",
    );
  });

  it("maps pending and approved device token responses", async () => {
    const responses: HttpResponseLike[] = [
      {
        status: 400,
        json: {
          error: "authorization_pending",
          error_description: "Waiting for approval",
        },
      },
      {
        status: 200,
        json: {
          access_token: "session-token",
          expires_in: 3600,
          scope: "sync",
        },
      },
    ];
    const httpClient: HttpClient = {
      request: vi.fn(async () => responses.shift() ?? { status: 500 }),
    };
    const client = new AuthClient(httpClient, "synch-cli");

    await expect(
      client.pollDeviceAuthorization("https://api.example.com", "device-code"),
    ).resolves.toEqual({
      status: "pending",
      intervalMs: 5_000,
      message: "Waiting for approval",
    });
    expect(httpClient.request).toHaveBeenCalledWith({
      url: "https://api.example.com/v1/auth/device/token",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "device-code",
        client_id: "synch-cli",
      }),
    });
    await expect(
      client.pollDeviceAuthorization("https://api.example.com", "device-code"),
    ).resolves.toEqual({
      status: "approved",
      accessToken: "session-token",
      expiresIn: 3600,
      scope: "sync",
    });
  });
});

function createClient(response: HttpResponseLike): {
  client: AuthClient;
  request: ReturnType<typeof vi.fn<(input: HttpRequestInput) => Promise<HttpResponseLike>>>;
} {
  const request = vi.fn(async (_input: HttpRequestInput) => response);
  return {
    client: new AuthClient({ request }, "synch-cli"),
    request,
  };
}
