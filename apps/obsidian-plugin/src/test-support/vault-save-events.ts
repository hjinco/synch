import type { SyncChangeSourceContext } from "@synch/sync-runtime";
import type { TFile } from "obsidian";
import { ObsidianSyncChangeSource } from "../adapters/change-source";
import { VaultEventReadiness } from "../adapters/startup-vault-changes";
import type { snapshotVault } from "./snapshot-vault";

/** Only the host emits synthetic events. The plugin resolves the TFile and queues the change. */
export async function vaultSaveEvents(vault: ReturnType<typeof snapshotVault>, context: SyncChangeSourceContext) {
  const { plugin, adapter } = vault;
  const listeners = new Map<string, (file: TFile) => void>();
  Object.assign(plugin.app.vault, {
    on: (name: string, handler: (file: TFile) => void) => listeners.set(name, handler),
  });
  plugin.registerEvent = () => {};
  const connection = new AbortController();
  const readiness = new VaultEventReadiness(plugin);
  new ObsidianSyncChangeSource({ plugin, readiness, vaultAdapter: adapter }).start(context);
  await readiness.activate(connection.signal);
  return {
    async save(path: string, text: string) {
      const operation = await adapter.exists(path) ? "modify" : "create";
      await vault.save(path, new TextEncoder().encode(text));
      const file = plugin.app.vault.getFileByPath(path);
      const listener = listeners.get(operation);
      if (!file || !listener) throw new Error(`Cannot deliver ${operation} for ${path}`);
      listener(file);
    },
    close() {
      connection.abort();
      listeners.clear();
    },
  };
}
