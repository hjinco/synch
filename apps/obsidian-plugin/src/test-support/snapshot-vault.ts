import { ObsidianVaultConfigSource } from "../adapters/vault-config-source";
import { DEFAULT_SYNC_FILE_RULES, type VaultConfigSyncRules } from "@synch/sync-runtime/rules";
import { Platform, TFile } from "obsidian";
import { ObsidianSyncVaultAdapter } from "../adapters/vault-adapter";
import { createTestPlugin } from "./test-plugin";

// The index and storage can change independently of a read already in flight.
export function snapshotVault(mobile: boolean, configDir: string) {
  const original = { ...Platform };
  Object.assign(Platform, {
    isMobile: mobile,
    isDesktop: !mobile,
    isMobileApp: mobile,
    isDesktopApp: !mobile,
  });
  const plugin = createTestPlugin({ configDir });
  const vault = plugin.app.vault;
  const storage = vault.adapter;
  let config: ObsidianVaultConfigSource | undefined;
  const adapter = new ObsidianSyncVaultAdapter(
    plugin,
    () => DEFAULT_SYNC_FILE_RULES,
    undefined,
    (path) => config?.isSyncablePath(path) ?? false,
  );
  const index = new Map<string, TFile>();
  let clock = 1;
  function indexFile(path: string, size: number, replace = false) {
    const previous = index.get(path);
    const file = !replace && previous ? previous : new TFile();
    const mtime = ++clock;
    file.path = path;
    file.stat = { size, mtime, ctime: file.stat?.ctime ?? mtime };
    index.set(path, file);
  }
  const stat = storage.stat.bind(storage);
  storage.stat = async (path) => {
    const current = await stat(path);
    const file = index.get(path);
    return current && file
      ? { ...current, mtime: file.stat.mtime, ctime: file.stat.ctime }
      : current;
  };
  vault.getFiles = () => [...index.values()];
  vault.getFileByPath = (path) => index.get(path) ?? null;
  const reads: Array<{ api: "vault" | "adapter"; size: number }> = [];
  const binary = storage.readBinary.bind(storage);
  const rename = storage.rename.bind(storage);
  let onMove: (() => Promise<void>) | undefined;
  storage.rename = async (from, to) => {
    const callback = onMove;
    onMove = undefined;
    await callback?.();
    await rename(from, to);
  };
  let onRead: (() => Promise<void>) | undefined;
  async function read(api: "vault" | "adapter", path: string) {
    const bytes = await binary(path);
    reads.push({ api, size: bytes.byteLength });
    const callback = onRead;
    onRead = undefined;
    await callback?.();
    return bytes;
  }
  vault.readBinary = (file) => read("vault", file.path);
  storage.readBinary = (path) => read("adapter", path);
  let bypasses = 0;
  function forbidden(): never {
    bypasses++;
    throw new Error("Unexpected filesystem access");
  }
  if (!mobile)
    Object.assign(storage, {
      getBasePath: forbidden,
      getFullPath: forbidden,
      readRange: forbidden,
    });
  Object.assign(adapter, { readBlock: forbidden });
  return {
    plugin,
    adapter,
    reads,
    configSource(this: void, rules: () => VaultConfigSyncRules) {
      config = new ObsidianVaultConfigSource(plugin, rules);
      return config;
    },
    get bypasses() {
      return bypasses;
    },
    restore() {
      Object.assign(Platform, original);
    },
    duringNextMove(callback: () => Promise<void>) {
      onMove = callback;
    },
    duringNextRead(callback: () => Promise<void>) {
      onRead = callback;
    },
    async save(path: string, bytes: Uint8Array, replace = false) {
      await adapter.writeBinary(path, bytes);
      indexFile(path, bytes.length, replace);
    },
    // Obsidian updates its TFile index asynchronously after adapter writes.
    async refreshIndex(paths: Iterable<string>) {
      for (const path of paths) {
        const current = await stat(path);
        if (current?.type === "file") indexFile(path, current.size);
        else index.delete(path);
      }
    },
    async remove(path: string) {
      await adapter.remove(path);
      index.delete(path);
    },
  };
}
