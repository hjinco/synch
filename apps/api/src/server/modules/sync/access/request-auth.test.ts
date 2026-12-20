import { testId } from "../../../../../test/helpers/uuid";
import { describe, expect, it } from "vitest";

import { VerifySyncTokenService } from "./service";
import { JoseSyncTokenCodec } from "./codec";
import { createRequestTokenVerifier, readSyncTokenFromRequest } from "./request-auth";

const SECRET = "unit-test-secret";

describe("sync token request authentication", () => {
  it("prefers the bearer token over websocket auth protocol", async () => {
    const codec = new JoseSyncTokenCodec(SECRET);
    const verifier = createRequestTokenVerifier(new VerifySyncTokenService(codec));
    const bearer = await codec.signSyncToken({
      sid: "sid-1",
      socketExp: Math.floor(Date.now() / 1000) + 900,
      sub: "user-1",
      vaultId: testId("vault-1"),
      localVaultId: testId("local-vault-1"),
      displayName: "User",
      scope: "vault:sync",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const protocol = await codec.signSyncToken({
      sid: "sid-1",
      socketExp: Math.floor(Date.now() / 1000) + 900,
      sub: "user-1",
      vaultId: testId("vault-2"),
      localVaultId: testId("local-vault-1"),
      displayName: "User",
      scope: "vault:sync",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const request = new Request("https://example.com", {
      headers: {
        authorization: `Bearer ${bearer}`,
        "sec-websocket-protocol": `synch.v1, synch.auth.${protocol}`,
      },
    });

    expect(readSyncTokenFromRequest(request)).toBe(bearer);
    await expect(verifier.requireSyncToken(request, testId("vault-1"))).resolves.toMatchObject({
      vaultId: testId("vault-1"),
    });
  });

  it("reads a websocket auth protocol when bearer auth is unavailable", () => {
    const request = new Request("https://example.com", {
      headers: { "sec-websocket-protocol": "synch.v1, synch.auth.token" },
    });
    expect(readSyncTokenFromRequest(request)).toBe("token");
  });
});
