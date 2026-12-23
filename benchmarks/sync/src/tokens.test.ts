import { expect, it } from "bun:test";
import { createSyncAccess, type SyncTokenResponse } from "@synch/sync-transport/access";
import { deviceTokens } from "./tokens";

const grant = (token: string, localVaultId = "local", expiresAt = 120): SyncTokenResponse => ({
  token,
  localVaultId,
  vaultId: "vault",
  expiresAt,
});

it("shares a pending grant and refreshes before expiry or on replica change", async () => {
  let now = 0,
    calls = 0,
    local = "local";
  const tokens = deviceTokens(
    {
      id: "vault",
      token: async (id) => grant(String(++calls), id, 120 + Math.floor(now / 1000)),
    },
    () => local,
    () => now,
  );
  const first = tokens.getSyncToken();
  expect(tokens.getSyncToken()).toBe(first);
  await first;
  now = 104_999;
  expect(tokens.getSyncToken()).toBe(first);
  now++;
  expect((await tokens.getSyncToken()).token).toBe("2");
  local = "other";
  expect((await tokens.getSyncToken()).localVaultId).toBe("other");
  expect(calls).toBe(3);
});

it("does not let a superseded issue overwrite the new grant or clear it on failure", async () => {
  for (const rejected of [false, true]) {
    const old = Promise.withResolvers<SyncTokenResponse>();
    let calls = 0;
    const tokens = deviceTokens(
      {
        id: "vault",
        token: async () => (++calls === 1 ? old.promise : grant("fresh")),
      },
      () => "local",
      () => 0,
    );
    const stale = tokens.getSyncToken();
    tokens.invalidateSyncToken();
    const fresh = tokens.getSyncToken();
    await fresh;
    if (rejected) {
      old.reject(new Error("denied"));
      await expect(stale).rejects.toThrow("denied");
    } else {
      old.resolve(grant("expired", "local", 1));
      await stale;
    }
    expect(tokens.getSyncToken()).toBe(fresh);
    expect(calls).toBe(2);
  }
});

it("retries after rejection and gets new credentials on HTTP 401 and forced refresh", async () => {
  let calls = 0;
  const access = createSyncAccess({
    ...deviceTokens(
      {
        id: "vault",
        token: async () => {
          if (++calls === 1) throw new Error("unavailable");
          return grant(String(calls));
        },
      },
      () => "local",
      () => 0,
    ),
    getApiBaseUrl: () => "https://example.test",
    httpClient: {
      request: async (input) => ({
        status: input.headers?.authorization === "Bearer 3" ? 200 : 401,
      }),
    },
  });
  await expect(access.getSyncToken()).rejects.toThrow("unavailable");
  expect(
    (await access.authorizedRequests.request({ path: "/v1/sync/roots/batch", method: "POST" }))
      .status,
  ).toBe(200);
  expect((await access.getSyncToken()).token).toBe("3");
  expect((await access.getSyncToken({ forceRefresh: true })).token).toBe("4");
});
