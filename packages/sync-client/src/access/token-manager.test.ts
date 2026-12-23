import { describe, expect, it, vi } from "bun:test";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncAccessClientLike } from "./token-manager";
import { SyncTokenManager } from "./token-manager";

describe("SyncTokenManager", () => {
  it("issues a token for the active vault", async () => {
    const issueSyncToken = vi.fn(async (): Promise<SyncTokenResponse> => ({
      token: "sync-token-1",
      expiresAt: 1_000 + 120,
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    }));
    const manager = createManager({ syncAccessClient: { issueSyncToken } });

    const token = await manager.getTokenForActiveRemoteVault();

    expect(token.token).toBe("sync-token-1");
    expect(issueSyncToken).toHaveBeenCalledWith("http://127.0.0.1:8787", "session-token", {
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    });
  });

  it("prefetches before the store opens and verifies the attached local ID before reuse", async () => {
    const getLocalVaultId = vi.fn(async () => "local-vault-1");
    const issueSyncToken = vi.fn<SyncAccessClientLike["issueSyncToken"]>(
      async (_url, _token, input) => ({
        ...input,
        token: "sync-token",
        expiresAt: 1_120,
      }),
    );
    const manager = createManager({ getLocalVaultId, syncAccessClient: { issueSyncToken } });
    await expect(manager.prefetchToken("local-vault-1")).resolves.toBeUndefined();
    expect(getLocalVaultId).not.toHaveBeenCalled();
    expect((await manager.getTokenForActiveRemoteVault()).token).toBe("sync-token");
    expect(getLocalVaultId).toHaveBeenCalledOnce();
    expect(issueSyncToken).toHaveBeenCalledOnce();
    getLocalVaultId.mockResolvedValue("local-vault-2");
    expect((await manager.getTokenForActiveRemoteVault()).localVaultId).toBe("local-vault-2");
    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  it("never verifies a new startup against a previously cached transport token", async () => {
    const token = {
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
      token: "old",
      expiresAt: 1_120,
    };
    const denied = new Error("denied");
    const issueSyncToken = vi.fn().mockResolvedValueOnce(token).mockRejectedValue(denied);
    const manager = createManager({ syncAccessClient: { issueSyncToken } });
    await manager.getTokenForActiveRemoteVault();
    await expect(manager.prefetchToken(token.localVaultId)).rejects.toBe(denied);
    await expect(manager.getTokenForActiveRemoteVault()).rejects.toBe(denied);
    expect(issueSyncToken).toHaveBeenCalledTimes(3);
  });

  it("renews the prefetched token at the refresh boundary after a slow layout", async () => {
    let now = 1_000_000;
    const token = {
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
      token: "early",
      expiresAt: 1_120,
    };
    const fresh = { ...token, token: "fresh", expiresAt: 1_225 };
    const issueSyncToken = vi.fn().mockResolvedValueOnce(token).mockResolvedValue(fresh);
    const manager = createManager({ now: () => now, syncAccessClient: { issueSyncToken } });
    await manager.prefetchToken(token.localVaultId);
    now = 1_105_000;
    expect(await manager.getTokenForActiveRemoteVault()).toBe(fresh);
    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  it.each([
    { token: " " },
    { expiresAt: 1_000 },
    { expiresAt: 999 },
    { expiresAt: NaN },
    { vaultId: "wrong" },
    { localVaultId: "wrong" },
  ])("refuses to verify or cache an invalid response %o", async (invalid) => {
    const token = {
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
      token: "valid",
      expiresAt: 1_120,
    };
    const issueSyncToken = vi
      .fn()
      .mockResolvedValueOnce({ ...token, ...invalid })
      .mockResolvedValue(token);
    const manager = createManager({ syncAccessClient: { issueSyncToken } });
    await expect(manager.prefetchToken("local-vault-1")).rejects.toThrow("Invalid sync token");
    expect(await manager.getTokenForActiveRemoteVault()).toEqual(token);
    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  it("leaves fresh transport authorization to the server when the device clock is ahead", async () => {
    const issueSyncToken = vi.fn<SyncAccessClientLike["issueSyncToken"]>(
      async (_url, _token, input) => ({
        ...input,
        token: "fresh",
        expiresAt: 1_120,
      }),
    );
    const manager = createManager({ now: () => 1_300_000, syncAccessClient: { issueSyncToken } });
    await expect(manager.prefetchToken("local-vault-1")).rejects.toThrow("Invalid sync token");
    expect((await manager.getTokenForActiveRemoteVault()).token).toBe("fresh");
    expect((await manager.getTokenForActiveRemoteVault()).token).toBe("fresh");
    expect(issueSyncToken).toHaveBeenCalledTimes(3);
  });

  it("reuses a cached token before expiry", async () => {
    const issueSyncToken = vi.fn(async (): Promise<SyncTokenResponse> => ({
      token: "sync-token-1",
      expiresAt: 1_120,
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    }));
    const manager = createManager({ syncAccessClient: { issueSyncToken } });

    const first = await manager.getTokenForActiveRemoteVault();
    const second = await manager.getTokenForActiveRemoteVault();

    expect(first).toBe(second);
    expect(issueSyncToken).toHaveBeenCalledTimes(1);
  });

  it("refreshes when the cached token is near expiry", async () => {
    const issueSyncToken = vi.fn();
    issueSyncToken.mockResolvedValueOnce({
      token: "sync-token-1",
      expiresAt: 1_010,
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    });
    issueSyncToken.mockResolvedValueOnce({
      token: "sync-token-2",
      expiresAt: 1_120,
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    });

    const manager = createManager({ syncAccessClient: { issueSyncToken } });

    const first = await manager.getTokenForActiveRemoteVault();
    const second = await manager.getTokenForActiveRemoteVault();

    expect(first.token).toBe("sync-token-1");
    expect(second.token).toBe("sync-token-2");
    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  for (const { title, key, initial, next } of [
    {
      title: "refreshes when the active vault changes",
      key: "vaultId",
      initial: "vault-1",
      next: "vault-2",
    },
    {
      title: "refreshes when the local vault id changes",
      key: "localVaultId",
      initial: "local-vault-1",
      next: "local-vault-2",
    },
  ] as const) {
    it(title, async () => {
      const ids = { vaultId: "vault-1", localVaultId: "local-vault-1" };
      const issueSyncToken = vi.fn<SyncAccessClientLike["issueSyncToken"]>(
        async (_url, _token, input) => ({
          ...input,
          token: `sync-token-${input[key]}`,
          expiresAt: 1_120,
        }),
      );
      const manager = createManager({
        getRemoteVaultId: () => ids.vaultId,
        getLocalVaultId: async () => ids.localVaultId,
        syncAccessClient: { issueSyncToken },
      });
      const first = await manager.getTokenForActiveRemoteVault();
      ids[key] = next;
      const second = await manager.getTokenForActiveRemoteVault();
      expect(first[key]).toBe(initial);
      expect(second[key]).toBe(next);
      expect(issueSyncToken).toHaveBeenCalledTimes(2);
    });
  }

  it("clears cached tokens explicitly", async () => {
    const issueSyncToken = vi.fn();
    issueSyncToken.mockResolvedValue({
      token: "sync-token",
      expiresAt: 1_120,
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    });
    const manager = createManager({ syncAccessClient: { issueSyncToken } });

    await manager.getTokenForActiveRemoteVault();
    manager.clear();
    await manager.getTokenForActiveRemoteVault();

    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  it.each(["apiBaseUrl", "sessionToken"] as const)(
    "does not reuse a token after %s changes",
    async (key) => {
      const context = { apiBaseUrl: "https://first.example", sessionToken: "first" };
      const issueSyncToken = vi.fn<SyncAccessClientLike["issueSyncToken"]>(
        async (_url, _session, input) => ({
          ...input,
          token: "token",
          expiresAt: 1_120,
        }),
      );
      const manager = createManager({
        getApiBaseUrl: () => context.apiBaseUrl,
        getAuthSessionToken: () => context.sessionToken,
        syncAccessClient: { issueSyncToken },
      });
      await manager.getTokenForActiveRemoteVault();
      context[key] = key === "apiBaseUrl" ? "https://second.example" : "second";
      await manager.getTokenForActiveRemoteVault();
      expect(issueSyncToken).toHaveBeenCalledTimes(2);
      expect(issueSyncToken).toHaveBeenLastCalledWith(
        context.apiBaseUrl,
        context.sessionToken,
        expect.anything(),
      );
    },
  );

  it("does not send a session to a server selected during the local ID read", async () => {
    let apiBaseUrl = "https://first.example";
    const issueSyncToken = vi.fn();
    const manager = createManager({
      getApiBaseUrl: () => apiBaseUrl,
      syncAccessClient: { issueSyncToken },
    });
    const pending = manager.getTokenForActiveRemoteVault();
    apiBaseUrl = "https://second.example";
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(issueSyncToken).not.toHaveBeenCalled();
  });

  it.each(["issued", "denied"])(
    "ignores a late %s response for another account",
    async (result) => {
      let session = "first";
      const manager = createManager({
        getAuthSessionToken: () => session,
        syncAccessClient: {
          async issueSyncToken(_url, _session, input) {
            session = "second";
            if (result === "denied") throw new Error("access denied");
            return { ...input, token: "token", expiresAt: 1_120 };
          },
        },
      });
      await expect(manager.getTokenForActiveRemoteVault()).rejects.toMatchObject({
        name: "AbortError",
      });
    },
  );

  it("keeps the new cache when issuance finishes after a clear", async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<SyncTokenResponse>();
    const token = {
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
      token: "fresh",
      expiresAt: 1_120,
    };
    const issueSyncToken = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      })
      .mockResolvedValue(token);
    const manager = createManager({ syncAccessClient: { issueSyncToken } });
    const original = manager.getTokenForActiveRemoteVault();
    await started.promise;
    manager.clear();
    await manager.getTokenForActiveRemoteVault();
    pending.resolve({ ...token, token: "stale" });
    await original;
    expect(await manager.getTokenForActiveRemoteVault()).toBe(token);
    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  it("skips a token invalidated while reading the local ID", async () => {
    const issueSyncToken = vi.fn<SyncAccessClientLike["issueSyncToken"]>(
      async (_url, _session, input) => ({
        ...input,
        token: "token",
        expiresAt: 1_120,
      }),
    );
    const manager = createManager({ syncAccessClient: { issueSyncToken } });
    const first = await manager.getTokenForActiveRemoteVault();
    const second = manager.getTokenForActiveRemoteVault();
    manager.clear();
    expect(await second).not.toBe(first);
    expect(issueSyncToken).toHaveBeenCalledTimes(2);
  });

  it("rejects when there is no auth session", async () => {
    const manager = createManager({ getAuthSessionToken: () => " " });

    await expect(manager.getTokenForActiveRemoteVault()).rejects.toMatchObject({
      code: "not_signed_in",
    });
  });

  it("rejects when there is no active vault", async () => {
    const manager = createManager({ getRemoteVaultId: () => null });

    await expect(manager.getTokenForActiveRemoteVault()).rejects.toMatchObject({
      code: "no_active_vault",
    });
  });

  it("rejects when the local vault id is missing", async () => {
    const manager = createManager({ getLocalVaultId: async () => " " });

    await expect(manager.getTokenForActiveRemoteVault()).rejects.toMatchObject({
      code: "missing_local_vault_id",
    });
  });
});

function createManager(
  overrides: Partial<{
    getApiBaseUrl: () => string;
    getAuthSessionToken: () => string;
    getRemoteVaultId: () => string | null;
    getLocalVaultId: () => Promise<string>;
    syncAccessClient: SyncAccessClientLike;
    now: () => number;
  }> = {},
): SyncTokenManager {
  const syncAccessClient = overrides.syncAccessClient ?? {
    async issueSyncToken(): Promise<SyncTokenResponse> {
      throw new Error("this test should not issue a sync token");
    },
  };
  return new SyncTokenManager({
    getApiBaseUrl: overrides.getApiBaseUrl ?? (() => "http://127.0.0.1:8787"),
    getAuthSessionToken: overrides.getAuthSessionToken ?? (() => "session-token"),
    getRemoteVaultId: overrides.getRemoteVaultId ?? (() => "vault-1"),
    getLocalVaultId: overrides.getLocalVaultId ?? (async () => "local-vault-1"),
    syncAccessClient,
    now: overrides.now ?? (() => 1_000_000),
  });
}
