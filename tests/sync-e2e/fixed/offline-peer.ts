import { SyncContentRuntime, createFixedBudget } from "@synch/sync-runtime/testing";
import type { TestVault } from "@synch/sync-testkit/account";
import { expect, onTestFinished, vi } from "bun:test";
import { offlineVault } from "../../../apps/obsidian-plugin/src/test-support/offline-vault";
import { VaultDevice } from "../harness/device";

export async function offlinePeer(
  baseUrl: string,
  cookie: string,
  mobile: boolean,
  remote: TestVault,
  grace = false,
  beforeOpen?: (vault: ReturnType<typeof offlineVault>) => Promise<void>,
) {
  const vault = offlineVault(mobile);
  const { adapter } = vault;
  let closeCurrent: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try {
      await closeCurrent?.();
    } finally {
      await vault.clear();
    }
  });

  async function open() {
    await closeCurrent?.();
    closeCurrent = undefined;
    const issue = vi.fn((localId: string) => remote.token(localId));
    const access = await vault.open(baseUrl, remote.id, cookie, (_, __, input) =>
      issue(input.localVaultId),
    );
    const { store } = access;
    const budget = createFixedBudget(mobile, undefined, {}, {});
    const fixed = budget as typeof budget & { fixedGrace(enabled: boolean): void };
    if (grace) fixed.fixedGrace(true);
    const content = new SyncContentRuntime({ byteBudget: budget });
    const device = new VaultDevice(
      "offline",
      baseUrl,
      { ...remote, token: access.token },
      remote.key,
      adapter,
      store,
      content,
      vault.configSource,
    );
    const { runtime, network } = device;
    closeCurrent = async () => {
      try {
        await device.close();
      } finally {
        try {
          await content.dispose();
        } finally {
          if (grace) fixed.fixedGrace(false);
          budget.dispose();
        }
      }
      expect(vault.bypasses).toBe(0);
    };
    async function disconnect() {
      await access.expire();
      issue.mockClear();
      issue.mockRejectedValue(new Error("Offline"));
      device.offline = true;
      network.sent.length = 0;
      network.uploads.length = 0;
    }
    async function expectOffline() {
      expect(device.errors).toEqual([]);
      expect(issue).not.toHaveBeenCalled();
      expect(network.sent).toEqual([]);
      expect(network.uploads).toEqual([]);
      // Prove that even a normal token lookup would have needed a refresh.
      await expect(access.token()).rejects.toThrow("Offline");
      expect(issue).toHaveBeenCalledOnce();
    }
    async function file(path: string) {
      return {
        stat: await adapter.statFile(path),
        currentStat: () => adapter.statFile(path),
        readBytes: () => adapter.readBytes(path),
      };
    }
    async function write(operation: "create" | "modify", path: string, text: string | Uint8Array) {
      await vault.save(path, typeof text === "string" ? new TextEncoder().encode(text) : text);
      return device.change({ operation, path, file: await file(path) });
    }
    async function rename(oldPath: string, path: string) {
      await vault.save(path, await adapter.readBytes(oldPath));
      await vault.remove(oldPath);
      return device.change({
        operation: "rename",
        oldPath,
        path,
        fromIncluded: true,
        file: await file(path),
      });
    }
    async function sync() {
      expect((await runtime.syncOnce(undefined)).complete, String(device.errors)).toBe(true);
      expect(device.errors).toEqual([]);
      expect(await store.listDirtyEntries()).toEqual([]);
    }
    await device.initialize(remote);
    return {
      device,
      store,
      runtime,
      network,
      budget,
      adapter,
      disconnect,
      expectOffline,
      write,
      rename,
      sync,
    };
  }
  await beforeOpen?.(vault);
  return { ...(await open()), vault, restart: open };
}
