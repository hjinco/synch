import "fake-indexeddb/auto";
import { TFile } from "obsidian";
import { ObsidianAuthSessionTokenStore } from "../adapters/auth-session-storage";
import { clearDexieSyncStore, createDexieSyncStore } from "../adapters/dexie-store";
import { writeStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { DEFAULT_SYNCH_PLUGIN_SETTINGS, SYNCH_SETTINGS_KEY } from "../settings/schema";
import { createTestPlugin } from "./test-plugin";

type Operation = "create" | "modify" | "rename" | "delete";
type Handler = (file: TFile, oldPath?: string) => void;

/** Physical storage and the Obsidian index persist through plugin reloads.
 * Only user actions send events. The plugin owns registration and replay. */
export function pluginVault(configDir: string) {
  const files = new Map<string, TFile>();
  const secrets = new Map<string, string>();
  const listeners = new Map<Operation, Set<Handler>>();
  let clock = 0;
  const plugin = createTestPlugin({
    configDir,
    onFileChange(path, size, previousPath) {
      const file = files.get(previousPath ?? path) ?? new TFile();
      if (previousPath) files.delete(previousPath);
      if (size === null) {
        files.delete(path);
        return;
      }
      file.path = path;
      const mtime = ++clock;
      file.stat = { size, mtime, ctime: file.stat?.ctime ?? mtime };
      files.set(path, file);
    },
  });
  plugin.manifest.version = "0.8.0";
  Object.assign(plugin.app, {
    secretStorage: {
      getSecret: (name: string) => secrets.get(name) ?? null,
      setSecret: (name: string, value: string) => secrets.set(name, value),
    },
  });
  const vault = plugin.app.vault;
  const storage = vault.adapter;
  const stat = storage.stat.bind(storage);
  storage.stat = async (path) => {
    const current = files.get(path);
    return current ? { ...current.stat, type: "file" } : stat(path);
  };
  vault.getFiles = () => [...files.values()].filter((file) => !file.path.startsWith("."));
  vault.getFileByPath = (path) => files.get(path) ?? null;
  vault.getAbstractFileByPath = (path) => vault.getFileByPath(path);
  vault.readBinary = (file) => storage.readBinary(file.path);
  Object.assign(vault, {
    on(operation: Operation, handler: Handler) {
      const group = listeners.get(operation) ?? new Set();
      listeners.set(operation, group);
      group.add(handler);
      return { operation, handler };
    },
  });
  const registered = new Set<{ operation: Operation; handler: Handler }>();
  Object.assign(plugin, {
    registerEvent(ref: { operation: Operation; handler: Handler }) {
      registered.add(ref);
    },
  });

  function file(path: string) {
    const current = files.get(path);
    if (!current) throw new Error(`No file at ${path}`);
    return current;
  }
  function emit(operation: Operation, target: TFile, oldPath?: string) {
    for (const handler of listeners.get(operation) ?? []) handler(target, oldPath);
  }

  return {
    plugin,
    storage,
    async bind(baseUrl: string, session: string, remote: { id: string; key: Uint8Array }) {
      await plugin.saveData({
        [SYNCH_SETTINGS_KEY]: { ...DEFAULT_SYNCH_PLUGIN_SETTINGS, apiBaseUrl: baseUrl },
      });
      await new ObsidianAuthSessionTokenStore(plugin).write(session);
      await writeStoredRemoteVaultKeySecret(plugin, { remoteVaultKey: remote.key });
      const store = await createDexieSyncStore(plugin);
      try {
        await store.writeSyncConnection({
          localVaultId: await store.readLocalVaultId(),
          remoteVaultId: remote.id,
          lastPulledCursor: 0,
        });
      } finally {
        await store.close();
      }
    },
    async save(path: string, bytes: Uint8Array) {
      const operation = files.has(path) ? "modify" : "create";
      await storage.writeBinary(path, bytes.slice().buffer);
      emit(operation, file(path));
    },
    async rename(from: string, to: string) {
      if (await storage.exists(to)) throw new Error(`Destination exists: ${to}`);
      const target = file(from);
      await storage.rename(from, to);
      emit("rename", target, from);
    },
    async remove(path: string) {
      const target = file(path);
      await storage.remove(path);
      emit("delete", target);
    },
    unload() {
      for (const { operation, handler } of registered) listeners.get(operation)?.delete(handler);
      registered.clear();
    },
    async clear() {
      secrets.clear();
      await clearDexieSyncStore(plugin);
    },
  };
}
