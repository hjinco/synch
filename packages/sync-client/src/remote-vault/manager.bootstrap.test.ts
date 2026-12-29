import { createPasswordWrappedRemoteVaultKey } from "@synch/vault-crypto";
import { describe, expect, it, vi } from "bun:test";
import { createManager, remoteVaultSummary } from "./__tests__/manager";
import type { RemoteVaultBootstrapResponse, RemoteVaultSummaryResponse, StoredRemoteVaultKeySecret } from "./types";

function bootstrapClient(createdWrapper: Awaited<ReturnType<typeof createPasswordWrappedRemoteVaultKey>>) {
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

  it("rejects a bootstrap containing only an unscoped password", async () => {
    const password = "vault-password";
    const wrapper = await createPasswordWrappedRemoteVaultKey(password, {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });
    const response = await bootstrapClient(wrapper).getRemoteVaultBootstrap("", "", "vault-remote");
    response.wrappers[0]!.userId = null;
    const manager = createManager({ remoteVaultClient: { getRemoteVaultBootstrap: async () => response } });
    await expect(manager.bootstrapRemoteVault({ vaultId: "vault-remote", password }))
      .rejects.toThrow("No active password wrapper");
    expect(manager.getActiveSession()).toBeNull();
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
      vaultId: "vault-remote", password: "vault-password",
    });

    expect(summary.vaultId).toBe("vault-remote");
    expect(summary.vaultName).toBe("Remote");
    expect(savedVaults[savedVaults.length - 1]?.remoteVaultKey).toBeInstanceOf(Uint8Array);
    expect(manager.getRemoteVaultStatus()).toEqual({ state: "loaded", label: "Remote" });
  });

  it("leaves no active session on a failed key write and can retry the same vault", async () => {
    const input = { vaultId: "vault-remote", password: "vault-password" };
    const wrapper = await createPasswordWrappedRemoteVaultKey(input.password, {
      kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
    });
    const saveSecret = vi.fn().mockRejectedValueOnce(new Error("Storage unavailable")).mockResolvedValueOnce(undefined);
    const manager = createManager({ saveSecret, remoteVaultClient: bootstrapClient(wrapper) });

    await expect(manager.bootstrapRemoteVault(input)).rejects.toThrow("Storage unavailable");
    expect(manager.hasConnectedRemoteVault()).toBe(false);
    expect(saveSecret.mock.calls[0]![0].remoteVaultKey).toEqual(new Uint8Array(32));
    await manager.bootstrapRemoteVault(input);
    expect(manager.getActiveSession()?.remoteVaultKey).toEqual(wrapper.remoteVaultKey);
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
      savedVaults, refreshUi, notify,
      remoteVaultClient: {
        getRemoteVaultBootstrap: async () => ({
          vault: remoteVaultSummary(),
          wrappers: [{
            id: "wrapper", vaultId: "vault-remote", keyVersion: 1,
            kind: "password", userId: "user-1", envelope: wrapper.envelope,
            createdAt: "2026-04-22T00:00:00.000Z", revokedAt: null,
          }],
        }),
      },
    });
    const beforeActivate = vi.fn(async () => { throw new Error("Local vault is no longer empty"); });
    await expect(manager.bootstrapRemoteVault({
      vaultId: "vault-remote", password: "vault-password",
    }, beforeActivate)).rejects.toThrow("Local vault is no longer empty");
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

    const manager = createManager({ savedVaults, remoteVaultClient: bootstrapClient(createdWrapper) });

    await expect(
      manager.bootstrapRemoteVault({ vaultId: "vault-remote", password: "wrong-password" }),
    ).rejects.toThrow("Unable to unlock vault. Check the password and try again.");
    expect(savedVaults).toEqual([]);
  });
});
