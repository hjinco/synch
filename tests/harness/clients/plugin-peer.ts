// Install the IndexedDB host before importing any of the Dexie adapters.
import { pluginVault } from "../../../apps/obsidian-plugin/src/test-support/plugin-vault";
import { InMemorySyncDiagnostics } from "@synch/sync-runtime/diagnostics";
import type { TestVault } from "@synch/sync-testkit/account";
import { expect, onTestFinished, vi } from "bun:test";
import { createDexieSyncStore } from "../../../apps/obsidian-plugin/src/adapters/dexie-store";
import { ObsidianSyncApplication } from "../../../apps/obsidian-plugin/src/app/sync-application";
import { CONFIG_DIR } from "../device";
import { DeviceNetwork } from "../network";

type Launch = { offline?: boolean; layout?: Promise<void> };

/** Persist the Obsidian instance across plugin reloads. Each load gets a new
 * application, token cache and transport. The observer owns a separate DB handle. */
export async function pluginPeer(
  baseUrl: string,
  session: string,
  remote: TestVault,
  name: string,
) {
  const vault = pluginVault(CONFIG_DIR);
  const { plugin } = vault;
  let close: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try {
      await close?.();
    } finally {
      await vault.clear();
    }
  });
  await vault.bind(baseUrl, session, remote);

  async function open({ offline = false, layout = Promise.resolve() }: Launch = {}) {
    await close?.();
    const network = new DeviceNetwork();
    const errors: unknown[] = [];
    const diagnostics = new InMemorySyncDiagnostics(name);
    const report = (error: unknown) => {
      errors.push(error);
    };
    const refreshUi = () => {};
    const offlineRequests: string[] = [];
    network.controls.beforeRequest((input) => {
      if (!offline) return;
      offlineRequests.push(new URL(input.url).pathname);
      throw new Error("Offline");
    });
    const app = new ObsidianSyncApplication({
      plugin,
      transport: network,
      notify: (message) => {
        report(message);
        return { hide() {} };
      },
      pauseRequested: () => false,
      auth: { getLocale: () => "en", notify: report },
      vault: { notify: report },
      sync: { diagnostics, notifyError: report, isOffline: () => offline },
      refreshUi,
      notifyError: report,
      emitUiEvent() {},
      onStoreReady() {},
      onVaultChanged() {},
      onVaultUnavailable() {
        report(new Error("Vault unavailable"));
      },
      onStop() {},
    });
    const store = await createDexieSyncStore(plugin);
    let stopped = false;
    close = async () => {
      if (stopped) return;
      stopped = true;
      if (network.controls.waiting) network.close();
      try {
        await app.stop();
      } finally {
        vault.unload();
        network.close();
        await store.close();
      }
    };
    const layoutReady = layout.then(() => app.registerVaultEvents());
    await app.initialize(layoutReady);

    async function connect() {
      if (!(await app.startup.waitForStartup())) throw new Error("Plugin unloaded during startup");
      await app.startup.startInitialSync();
      if (errors.length) throw new AggregateError(errors, `${name}: plugin startup failed`);
    }

    function disconnect() {
      app.sync.stopAutoSyncAndMarkPaused();
      app.clearSyncTokenState();
      offline = true;
      network.sent.length = 0;
      network.uploads.length = 0;
    }
    async function expectOffline() {
      expect(errors).toEqual([]);
      expect(offlineRequests).toEqual([]);
      expect(network.sent).toEqual([]);
      expect(network.uploads).toEqual([]);
      await expect(app.getSyncTokenForActiveRemoteVault()).rejects.toThrow("Offline");
      expect(offlineRequests).toEqual(["/v1/sync/token"]);
    }
    // A disconnected test participant stopped automatic sync. Re-enable it
    // through the same readiness check as the plugin's sync toggle.
    async function reconnect() {
      offline = false;
      await app.readiness.ensureAutoSyncState();
    }
    function resume() {
      offline = false;
      app.startup.queueAutoSyncResume();
    }

    const pending = async () => (await store.listDirtyEntries(1)).length > 0;
    async function waitForSync(cursor?: number) {
      await vi.waitFor(
        async () => {
          if (errors.length) throw new AggregateError(errors, `${name}: ${errors.join(", ")}`);
          if (cursor !== undefined) expect(await store.getCursor(), name).toBe(cursor);
          expect(await pending(), name).toBe(false);
          expect(app.sync.hasInFlightSync(), name).toBe(false);
          expect(app.sync.getSyncState(), name).toBe("up_to_date");
        },
        { timeout: 10_000 },
      );
    }

    return {
      name,
      network,
      store,
      errors,
      vault,
      layoutReady,
      pending,
      connect,
      disconnect,
      reconnect,
      resume,
      expectOffline,
      waitForSync,
      sync: () => app.syncNow(),
      state: () => app.sync.getSyncState(),
      inFlight: () => app.sync.hasInFlightSync(),
      stop: close,
    };
  }

  return { ...(await open()), restart: open };
}
