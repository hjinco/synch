import { describe, expect, it, vi } from "bun:test";

import { createManager } from "./__tests__/manager";
import type { StoredRemoteVaultKeySecret } from "./types";

describe("RemoteVaultManager session state", () => {
  it("disconnects the current vault from this device", async () => {
    const savedVaults: Array<StoredRemoteVaultKeySecret | null> = [];
    const notify = vi.fn();
    const refreshUi = vi.fn();
    const storedVault: StoredRemoteVaultKeySecret = {
      remoteVaultKey: new Uint8Array([1, 2, 3]),
    };

    const manager = createManager({
      storedVaultId: "vault-connected",
      storedVault,
      savedVaults,
      refreshUi,
      notify,
    });

    expect(manager.hasConnectedRemoteVault()).toBe(true);
    expect(manager.getRemoteVaultStatus()).toEqual({ state: "stored_inactive" });

    await manager.disconnectRemoteVault();

    expect(savedVaults[savedVaults.length - 1]).toBeNull();
    expect(manager.getActiveSession()).toBeNull();
    expect(notify).toHaveBeenCalledWith({
      type: "disconnected",
      label: "vault-connected",
    });
    expect(refreshUi).toHaveBeenCalled();
  });

  it("restores the saved ID and key once without fetching a bootstrap", () => {
    const refreshUi = vi.fn();
    const storedVault: StoredRemoteVaultKeySecret = {
      remoteVaultKey: new Uint8Array([7, 8, 9]),
    };

    const manager = createManager({
      storedVaultId: "vault-restored",
      storedVault,
      refreshUi,
    });

    manager.restoreStoredSessionIfNeeded();
    manager.restoreStoredSessionIfNeeded();

    expect(manager.getActiveSession()?.summary).toEqual({ vaultId: "vault-restored" });
    expect(manager.getActiveSession()?.remoteVaultKey).toEqual(storedVault.remoteVaultKey);
    expect(refreshUi).toHaveBeenCalledOnce();
  });
});
