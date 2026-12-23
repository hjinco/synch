import { createPasswordWrappedRemoteVaultKey } from "@synch/vault-crypto";
import { describe, expect, it, vi } from "bun:test";
import { createManager, remoteVaultSummary } from "./__tests__/manager";
import type {
  RemoteVaultBootstrapResponse,
  RemoteVaultSummaryResponse,
  StoredRemoteVaultKeySecret,
} from "./types";

function bootstrapClient(
  createdWrapper: Awaited<ReturnType<typeof createPasswordWrappedRemoteVaultKey>>,
) {
  return {
    getRemoteVaultBootstrap: async (
      _apiBaseUrl: string,
      _sessionToken: string,
      vaultId: string,
    ): Promise<RemoteVaultBootstrapResponse> => ({
      vault: remoteVaultSummary({ id: vaultId }),
      wrappers: [
        {
          id: "wrapper-1",
          vaultId,
          keyVersion: 1,
          kind: "password",
          userId: "user-1",
          envelope: createdWrapper.envelope,
          createdAt: "2026-04-22T00:00:00.000Z",
          revokedAt: null,
        },
      ],
    }),
  };
}

describe("RemoteVaultManager bootstrap", () => {
  it("lists remote vaults for bootstrap selection", async () => {
    const manager = createManager({
      remoteVaultClient: {
        listRemoteVaults: async (): Promise<RemoteVaultSummaryResponse> => ({
          vaults: [remoteVaultSummary()],
        }),
      },
    });

    const vaults = await manager.listRemoteVaults();

    expect(vaults).toHaveLength(1);
    expect(vaults[0]?.id).toBe("vault-remote");
    expect(vaults[0]?.name).toBe("Remote");
  });

  it("connects the selected remote vault", async () => {
    const savedVaults: Array<StoredRemoteVaultKeySecret | null> = [];
    const createdWrapper = await createPasswordWrappedRemoteVaultKey("vault-password", {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });

    const manager = createManager({
      savedVaults,
      remoteVaultClient: {
        ...bootstrapClient(createdWrapper),
        listRemoteVaults: async (): Promise<RemoteVaultSummaryResponse> => ({
          vaults: [remoteVaultSummary()],
        }),
      },
    });

    const summary = await manager.bootstrapRemoteVault({
      vaultId: "vault-remote",
      password: "vault-password",
    });

    expect(summary.vaultId).toBe("vault-remote");
    expect(summary.vaultName).toBe("Remote");
    expect(savedVaults[savedVaults.length - 1]?.remoteVaultKey).toBeInstanceOf(Uint8Array);
    expect(manager.getRemoteVaultStatus()).toEqual({ state: "loaded", label: "Remote" });
  });

  it("does not announce a connection if the host clears the session during refresh", async () => {
    const wrapper = await createPasswordWrappedRemoteVaultKey("vault-password", {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });
    const refreshUi = vi.fn();
    const notify = vi.fn();
    const manager = createManager({
      refreshUi,
      notify,
      remoteVaultClient: bootstrapClient(wrapper),
    });
    refreshUi.mockImplementationOnce(() => manager.clearSession());

    await expect(
      manager.bootstrapRemoteVault({ vaultId: "vault-remote", password: "vault-password" }),
    ).rejects.toThrow("Vault session is not loaded.");
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not persist or activate a key when host safety changes during bootstrap", async () => {
    const savedVaults: Array<StoredRemoteVaultKeySecret | null> = [];
    const refreshUi = vi.fn();
    const notify = vi.fn();
    const wrapper = await createPasswordWrappedRemoteVaultKey("vault-password", {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });
    const manager = createManager({
      savedVaults,
      refreshUi,
      notify,
      remoteVaultClient: {
        getRemoteVaultBootstrap: async () => ({
          vault: remoteVaultSummary(),
          wrappers: [
            {
              id: "wrapper",
              vaultId: "vault-remote",
              keyVersion: 1,
              kind: "password",
              userId: "user-1",
              envelope: wrapper.envelope,
              createdAt: "2026-04-22T00:00:00.000Z",
              revokedAt: null,
            },
          ],
        }),
      },
    });
    const beforeActivate = vi.fn(async () => {
      throw new Error("Local vault is no longer empty");
    });
    await expect(
      manager.bootstrapRemoteVault(
        {
          vaultId: "vault-remote",
          password: "vault-password",
        },
        beforeActivate,
      ),
    ).rejects.toThrow("Local vault is no longer empty");
    expect(beforeActivate).toHaveBeenCalledOnce();
    expect(manager.getActiveSession()).toBeNull();
    expect(savedVaults).toEqual([]);
    expect(refreshUi).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("reports a friendly error when the password cannot unwrap the vault key", async () => {
    const savedVaults: Array<StoredRemoteVaultKeySecret | null> = [];
    const createdWrapper = await createPasswordWrappedRemoteVaultKey("vault-password", {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });

    const manager = createManager({
      savedVaults,
      remoteVaultClient: bootstrapClient(createdWrapper),
    });

    await expect(
      manager.bootstrapRemoteVault({ vaultId: "vault-remote", password: "wrong-password" }),
    ).rejects.toThrow("Unable to unlock vault. Check the password and try again.");
    expect(savedVaults).toEqual([]);
  });

  it("connects a remote vault directly with an unwrapped 32-byte key", async () => {
    const savedVaults: Array<StoredRemoteVaultKeySecret | null> = [];
    const createdWrapper = await createPasswordWrappedRemoteVaultKey("vault-password", {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });
    const notify = vi.fn();
    const manager = createManager({
      savedVaults,
      notify,
      remoteVaultClient: bootstrapClient(createdWrapper),
    });

    const summary = await manager.connectRemoteVaultWithKey({
      vaultId: "vault-remote",
      remoteVaultKey: createdWrapper.remoteVaultKey,
    });

    expect(summary.vaultId).toBe("vault-remote");
    expect(summary.vaultName).toBe("Remote");
    expect(Array.from(savedVaults[savedVaults.length - 1]?.remoteVaultKey ?? [])).toEqual(
      Array.from(createdWrapper.remoteVaultKey),
    );
    expect(notify).toHaveBeenCalledWith({ type: "connected", label: "Remote" });
  });

  it("rejects connectRemoteVaultWithKey when the key length is invalid", async () => {
    const manager = createManager({});
    await expect(
      manager.connectRemoteVaultWithKey({
        vaultId: "vault-remote",
        remoteVaultKey: new Uint8Array(16),
      }),
    ).rejects.toThrow("Vault key must be 32 bytes.");
  });
});
