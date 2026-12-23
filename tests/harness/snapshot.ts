import {
  SyncContentRuntime,
  createBytesInFlightBudget,
  createTestSyncStore,
} from "@synch/sync-runtime/testing";
import { createVault } from "@synch/sync-testkit/account";
import { expect, onTestFinished } from "bun:test";
import { snapshotVault } from "../../apps/obsidian-plugin/src/test-support/snapshot-vault";
import { CONFIG_DIR, VaultDevice } from "./device";

const MiB = 1024 ** 2;

export function snapshotSetup(
  platform: string,
  account: () => { baseUrl: string; cookie: string },
) {
  const mobile = platform === "mobile";
  return async function setup(
    bulk?: number | "legacy",
    existing?: {
      remote: Awaited<ReturnType<typeof createVault>>;
      vault?: ReturnType<typeof snapshotVault>;
      store?: ReturnType<typeof createTestSyncStore>;
    },
  ) {
    const { baseUrl, cookie } = account();
    const remote = existing?.remote ?? (await createVault(baseUrl, cookie));
    const vault = existing?.vault ?? snapshotVault(mobile, CONFIG_DIR);
    const protectedBytes = (mobile ? 8 : 24) * MiB;
    const limit = typeof bulk === "number" ? protectedBytes + bulk : undefined;
    const budget =
      bulk === "legacy"
        ? createBytesInFlightBudget(4 * MiB)
        : createBytesInFlightBudget(limit, mobile);
    const content = new SyncContentRuntime({ byteBudget: budget });
    const store = existing?.store ?? createTestSyncStore(undefined, null);
    const device = new VaultDevice(
      platform,
      baseUrl,
      remote,
      remote.key,
      vault.adapter,
      store,
      content,
      vault.configSource,
    );
    const { runtime } = device;
    runtime.enableAdmissionMetrics();
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      try {
        await device.close();
        await content.dispose();
        expect(vault.bypasses).toBe(0);
        expect(runtime.hasInFlightSyncWork()).toBe(false);
      } finally {
        budget.dispose();
      }
    }
    if (!existing?.vault) onTestFinished(() => vault.restore());
    onTestFinished(close);
    await device.initialize(remote);
    return { device, vault, runtime, store, content, budget, remote, close };
  };
}
