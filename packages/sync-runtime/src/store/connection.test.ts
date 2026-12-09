import { describe, expect, it } from "vitest";

import { getOrCreateStoredLocalVaultId } from "./connection";
import type { SyncConnection } from "./records";
import type { SyncConnectionStore } from "./ports";

describe("local vault id storage", () => {
  it("keeps the first binding when two remote vaults open the same store", async () => {
    const store = createStore();
    const first = getOrCreateStoredLocalVaultId(store, "  remote-a  ");
    const competing = getOrCreateStoredLocalVaultId(store, "remote-b");
    await expect(competing).rejects.toThrow("different remote vault");
    await expect(getOrCreateStoredLocalVaultId(store, "remote-a")).resolves.toBe(await first);
    expect((await store.readSyncConnection())?.remoteVaultId).toBe("remote-a");
  });

  it("creates and persists a local vault id once", async () => {
    const store = createStore();

    const first = await getOrCreateStoredLocalVaultId(store, "remote-vault-a");
    const second = await getOrCreateStoredLocalVaultId(store, "remote-vault-a");

    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(await store.readSyncConnection()).toEqual({
      localVaultId: first,
      remoteVaultId: "remote-vault-a",
      lastPulledCursor: 0,
    });
  });
});

function createStore(): SyncConnectionStore {
  let identity: SyncConnection | null = null;
  const localVaultId = crypto.randomUUID();

  return {
    async readLocalVaultId(): Promise<string> {
      return localVaultId;
    },
    async readSyncConnection(): Promise<SyncConnection | null> {
      return identity;
    },
    async writeSyncConnection(nextIdentity: SyncConnection): Promise<void> {
      identity = { ...nextIdentity };
    },
  };
}
