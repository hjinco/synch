import { describe, expect, it, vi } from "vitest";

import { IssueSyncTokenService } from "./service";
import type { SyncTokenClaims } from "./token";

function accessibleVault() {
  return {
    id: "vault-1",
    organizationId: "org-1",
    name: "Vault",
    activeKeyVersion: 1,
    createdAt: new Date(0),
    deletedAt: null,
    purgeStatus: null,
    purgeError: null,
    sharedAt: null,
    accessVersion: 1,
  };
}

describe("IssueSyncTokenService", () => {
  it("issues a token for an accessible vault", async () => {
    const vaultService = {
      getAccessibleVault: vi.fn(async () => accessibleVault()),
    };
    const signer = {
      signSyncToken: vi.fn(async (_claims: SyncTokenClaims) => "token"),
    };
    const pauseReader = { readSyncPause: vi.fn(async () => null) };
    const useCase = new IssueSyncTokenService({
      vault: vaultService,
      signer,
      pause: pauseReader,
      ttlSeconds: 120,
    });

    await expect(
      useCase.issueSyncToken({
        sessionId: "sid-1",
        sessionExpiresAt: Date.now() + 86_400_000,
        userId: "user-1",
        vaultId: "vault-1",
        localVaultId: "local-vault-1",
        displayName: "Ada",
      }),
    ).resolves.toEqual({
      token: "token",
      expiresAt: expect.any(Number),
      vaultId: "vault-1",
      localVaultId: "local-vault-1",
    });
    expect(signer.signSyncToken).toHaveBeenCalledWith(
      expect.objectContaining({
        sid: "sid-1",
        sub: "user-1",
        vaultId: "vault-1",
        localVaultId: "local-vault-1",
        displayName: "Ada",
        scope: "vault:sync",
      }),
    );
  });

  it("bounds both credentials by the login session and caps socket authorization at 15 minutes", async () => {
    const signSyncToken = vi.fn(async (_claims: SyncTokenClaims) => "token");
    const issuer = new IssueSyncTokenService({
      vault: { getAccessibleVault: async () => accessibleVault() },
      pause: { readSyncPause: async () => null },
      signer: { signSyncToken },
    });
    const input = {
      userId: "user",
      sessionId: "login",
      vaultId: "vault-1",
      localVaultId: "local",
      displayName: "",
    };
    const end = Date.now() + 30_000;
    await issuer.issueSyncToken({ ...input, sessionExpiresAt: end });
    expect(signSyncToken.mock.calls[0][0]).toMatchObject({
      sid: "login",
      exp: Math.floor(end / 1000),
      socketExp: Math.floor(end / 1000),
    });
    await issuer.issueSyncToken({ ...input, sessionExpiresAt: Date.now() + 3_600_000 });
    const { iat, exp, socketExp } = signSyncToken.mock.calls[1][0];
    expect(exp - iat).toBe(120);
    expect(socketExp - iat).toBe(900);
    await expect(
      issuer.issueSyncToken({ ...input, sessionExpiresAt: Date.now() - 1 }),
    ).rejects.toMatchObject({ code: "expired_token" });
    expect(signSyncToken).toHaveBeenCalledTimes(2);
  });

  it("rejects issuing a token for a vault the caller cannot access", async () => {
    const vaultService = {
      getAccessibleVault: vi.fn(async () => null),
    };
    const signer = { signSyncToken: vi.fn(async () => "token") };
    const pauseReader = { readSyncPause: vi.fn(async () => null) };
    const useCase = new IssueSyncTokenService({ vault: vaultService, signer, pause: pauseReader });

    await expect(
      useCase.issueSyncToken({
        sessionId: "sid-1",
        sessionExpiresAt: Date.now() + 86_400_000,
        userId: "user-1",
        vaultId: "vault-foreign",
        localVaultId: "local-vault-1",
        displayName: "Ada",
      }),
    ).rejects.toMatchObject({ code: "vault_access_denied" });
    expect(signer.signSyncToken).not.toHaveBeenCalled();
  });

  it("rejects token issuance while the vault is paused", async () => {
    const vaultService = {
      getAccessibleVault: vi.fn(async () => accessibleVault()),
    };
    const signer = { signSyncToken: vi.fn(async () => "token") };
    const pauseReader = {
      readSyncPause: vi.fn(async () => ({
        pausedAt: 1,
        reason: "staged blob remained staged for at least one hour",
      })),
    };
    const useCase = new IssueSyncTokenService({ vault: vaultService, signer, pause: pauseReader });

    await expect(
      useCase.issueSyncToken({
        sessionId: "sid-1",
        sessionExpiresAt: Date.now() + 86_400_000,
        userId: "user-1",
        vaultId: "vault-1",
        localVaultId: "local-vault-1",
        displayName: "Ada",
      }),
    ).rejects.toMatchObject({ code: "sync_paused" });
    expect(signer.signSyncToken).not.toHaveBeenCalled();
  });
});

it("checks live access before allowing an explicit server resume", async () => {
  const vaultService = { getAccessibleVault: vi.fn(async () => accessibleVault()) };
  const signer = { signSyncToken: vi.fn(async () => "token") };
  const pauseReader = {
    readSyncPause: vi.fn(async () => ({ pausedAt: 1, reason: "manual: pause" })),
  };
  const resumer = { resumeSync: vi.fn(async () => ({ syncPause: null })) };
  const accessReader = vi.fn(async () => {
    throw new Error("membership revoked");
  });
  const issuer = new IssueSyncTokenService({
    vault: vaultService,
    signer,
    pause: { ...pauseReader, ...resumer },
    readAccess: accessReader,
  });
  await expect(
    issuer.issueSyncToken({
      sessionId: "sid-1",
      sessionExpiresAt: Date.now() + 86_400_000,
      userId: "user-1",
      vaultId: "vault-1",
      localVaultId: "device",
      displayName: "User",
      resumeSync: true,
    }),
  ).rejects.toThrow("membership revoked");
  expect(resumer.resumeSync).not.toHaveBeenCalled();
  expect(signer.signSyncToken).not.toHaveBeenCalled();
});

it("checks the pause state returned by a requested resume before signing", async () => {
  const pause = {
    readSyncPause: vi.fn(async () => ({ pausedAt: 1, reason: "repair" })),
    resumeSync: vi.fn(async () => ({ syncPause: { pausedAt: 1, reason: "repair" } })),
  };
  const signer = { signSyncToken: vi.fn(async () => "token") };
  const issuer = new IssueSyncTokenService({
    vault: { getAccessibleVault: async () => accessibleVault() },
    pause,
    signer,
  });
  await expect(
    issuer.issueSyncToken({
      sessionId: "sid-1",
      sessionExpiresAt: Date.now() + 86_400_000,
      userId: "user-1",
      vaultId: "vault-1",
      localVaultId: "device",
      displayName: "User",
      resumeSync: true,
    }),
  ).rejects.toMatchObject({ code: "sync_paused" });
  expect(pause.resumeSync).toHaveBeenCalledWith("vault-1");
  expect(pause.readSyncPause).toHaveBeenCalledTimes(1);
  expect(signer.signSyncToken).not.toHaveBeenCalled();
});
