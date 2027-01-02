import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "@synch/sync-runtime/rules";
import { SyncStateChangedError } from "@synch/sync-runtime/vault";
import { describe, expect, it, vi } from "bun:test";

import { createTestPlugin } from "../test-support/test-plugin";
import { ObsidianVaultConfigSource } from "./vault-config-source";

describe("ObsidianVaultConfigSource", () => {
  it("only lists folders that can contain selected settings in a custom config directory", async () => {
    const plugin = createTestPlugin({ configDir: ".mobile" });
    const { adapter, configDir } = plugin.app.vault;
    const path = (relative: string) => `${configDir}/${relative}`;
    await adapter.mkdir(configDir);
    for (const name of [
      "app.json", "cache/unused.json", "plugins/calendar/data.json", "plugins/calendar/main.js",
      "plugins/calendar/cache/data.json", "plugins/synch/data.json", "themes/demo/style/theme.css",
      "themes/demo/node_modules/index.js", "snippets/nested/colors.css", "snippets/.git/config",
    ]) await adapter.write(path(name), "{}");
    const rules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true, themesAndSnippets: false };
    const source = new ObsidianVaultConfigSource(plugin, () => rules);
    const list = vi.spyOn(adapter, "list");
    const stat = vi.spyOn(adapter, "stat");
    const check = async (folders: string[], paths: string[]) => {
      list.mockClear();
      stat.mockClear();
      const files = await source.listFiles();
      expect(files.map(file => file.path)).toEqual(paths.map(path));
      expect(list.mock.calls.map(([name]) => name)).toEqual([configDir, ...folders.map(path)]);
      expect(stat.mock.calls.map(([name]) => name)).toEqual([configDir, ...paths.map(path)]);
    };
    await check([], ["app.json"]);
    rules.communityPluginData = true;
    await check(["plugins", "plugins/calendar"], ["plugins/calendar/data.json", "app.json"]);
    rules.communityPluginData = false;
    rules.communityPluginFiles = true;
    await check(["plugins", "plugins/calendar"], ["plugins/calendar/main.js", "app.json"]);
    rules.communityPluginFiles = false;
    rules.themesAndSnippets = true;
    await check(["snippets", "snippets/nested", "themes", "themes/demo", "themes/demo/style"],
      ["snippets/nested/colors.css", "themes/demo/style/theme.css", "app.json"]);
    rules.enabled = false;
    list.mockClear();
    stat.mockClear();
    expect(await source.listFiles()).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
  });

  it("bounds concurrent stats across plugin folders and returns files in listing order", async () => {
    const plugin = createTestPlugin();
    const { adapter, configDir } = plugin.app.vault;
    await adapter.mkdir(configDir);
    const paths = Array.from({ length: 9 }, (_, i) => `${configDir}/plugins/p${i}/data.json`);
    for (const path of paths) await adapter.write(path, "{}");
    const source = new ObsidianVaultConfigSource(plugin, () => ({
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true, communityPluginData: true,
    }));
    const original = adapter.stat.bind(adapter);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const finished: string[] = [];
    vi.spyOn(adapter, "stat").mockImplementation(async path => {
      if (path === configDir) return original(path);
      active++;
      peak = Math.max(peak, active);
      started.resolve();
      if (path === paths[0]) await release.promise;
      const stat = await original(path);
      finished.push(path);
      active--;
      return stat;
    });
    const listing = source.listFiles();
    await started.promise;
    release.resolve();
    const files = await listing;
    expect(peak).toBe(4);
    expect(active).toBe(0);
    expect(finished[0]).not.toBe(paths[0]);
    expect(files.map(file => file.path)).toEqual(paths);
  });

  it("rejects incomplete scans of an existing folder or a listed file", async () => {
    const plugin = createTestPlugin();
    const { adapter, configDir } = plugin.app.vault;
    const source = new ObsidianVaultConfigSource(plugin, () => ({
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true,
    }));
    await expect(source.listFiles()).resolves.toEqual([]);
    await adapter.mkdir(configDir);
    await adapter.write(`${configDir}/app.json`, "{}");
    const folder = await adapter.stat(configDir);
    vi.spyOn(adapter, "stat").mockResolvedValueOnce(null)
      .mockResolvedValueOnce(folder).mockResolvedValueOnce(null);
    await expect(source.listFiles()).rejects.toBeInstanceOf(SyncStateChangedError);
    await expect(source.listFiles()).rejects.toBeInstanceOf(SyncStateChangedError);
    await expect(source.listFiles()).resolves.toHaveLength(1);
  });

  it("checks the latest settings in bounded folder batches", async () => {
    const plugin = createTestPlugin();
    const { adapter, configDir } = plugin.app.vault;
    await adapter.mkdir(configDir);
    const plugins = `${configDir}/plugins`;
    const folders = Array.from({ length: 499 }, (_, i) => `${configDir}/cache${i}`);
    folders.push(plugins, `${configDir}/themes`);
    const rules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true, communityPluginData: true };
    const list = vi.spyOn(adapter, "list").mockImplementation(async path => {
      if (path === configDir) return { files: [], folders };
      if (path === plugins) rules.themesAndSnippets = false;
      return { folders: [], files: [] };
    });
    const source = new ObsidianVaultConfigSource(plugin, () => rules);
    expect(await source.listFiles()).toEqual([]);
    expect(list.mock.calls.map(([path]) => path)).toEqual([configDir, plugins]);
  });

  it("checks the latest rules once per batch before requesting file stats", async () => {
    const plugin = createTestPlugin();
    const { adapter, configDir } = plugin.app.vault;
    await adapter.mkdir(configDir);
    const app = `${configDir}/app.json`;
    await adapter.write(app, "{}");
    const ignored = Array.from({ length: 499 }, (_, i) => `${configDir}/${i}.tmp`);
    vi.spyOn(adapter, "list").mockResolvedValue({
      folders: [], files: [...ignored, app, `${configDir}/hotkeys.json`],
    });
    const stat = vi.spyOn(adapter, "stat");
    const enabled = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const rules = vi.fn(() => DEFAULT_VAULT_CONFIG_SYNC_RULES)
      .mockReturnValueOnce(enabled) // Start the scan.
      .mockReturnValueOnce(enabled); // Disable config sync after the first batch.
    const files = await new ObsidianVaultConfigSource(plugin, rules).listFiles();
    expect(files.map(file => file.path)).toEqual([app]);
    expect(stat.mock.calls.map(([path]) => path)).toEqual([configDir, app]);
    expect(rules).toHaveBeenCalledTimes(3);
  });

  it("lists allowlisted config files through the adapter", async () => {
    const plugin = createTestPlugin();
    const configDir = plugin.app.vault.configDir;
    await plugin.app.vault.adapter.mkdir(configDir);
    await plugin.app.vault.adapter.mkdir(`${configDir}/plugins`);
    await plugin.app.vault.adapter.mkdir(`${configDir}/plugins/calendar`);
    await plugin.app.vault.adapter.write(`${configDir}/app.json`, "{}");
    await plugin.app.vault.adapter.write(`${configDir}/workspace.json`, "{}");
    await plugin.app.vault.adapter.write(
      `${configDir}/plugins/calendar/manifest.json`,
      "{}",
    );
    await plugin.app.vault.adapter.write(
      `${configDir}/plugins/calendar/data.json`,
      "{}",
    );

    const source = new ObsidianVaultConfigSource(plugin, () => ({
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
      enabled: true,
      communityPluginFiles: true,
      communityPluginData: false,
    }));

    const read = vi.spyOn(plugin.app.vault.adapter, "readBinary");
    const files = await source.listFiles();
    expect(files.map((file) => file.path).sort()).toEqual([
      `${configDir}/app.json`,
      `${configDir}/plugins/calendar/manifest.json`,
    ]);
    expect(read).not.toHaveBeenCalled();
    const updated = '{"updated":true}';
    await plugin.app.vault.adapter.write(`${configDir}/app.json`, updated);
    const app = files.find(file => file.path === `${configDir}/app.json`);
    await expect(app?.readBytes()).resolves.toEqual(new TextEncoder().encode(updated));
  });
});
