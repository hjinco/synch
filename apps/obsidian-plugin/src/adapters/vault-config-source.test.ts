import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "@synch/sync-runtime/rules";
import { SyncStateChangedError } from "@synch/sync-runtime/vault";
import { describe, expect, it, vi } from "bun:test";

import { createTestPlugin } from "../test-support/test-plugin";
import { ObsidianVaultConfigSource } from "./vault-config-source";

describe("ObsidianVaultConfigSource", () => {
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

  it("prunes plugins, plugins/synch, depth-2 plugin subfolders, and disabled theme/snippet trees", async () => {
    const plugin = createTestPlugin();
    const { adapter, configDir } = plugin.app.vault;
    await adapter.mkdir(configDir);
    await adapter.mkdir(`${configDir}/themes`);
    await adapter.mkdir(`${configDir}/themes/Minimal`);
    await adapter.mkdir(`${configDir}/snippets`);
    await adapter.mkdir(`${configDir}/plugins`);
    await adapter.mkdir(`${configDir}/plugins/synch`);
    await adapter.mkdir(`${configDir}/plugins/calendar`);
    await adapter.mkdir(`${configDir}/plugins/calendar/cache`);
    await adapter.mkdir(`${configDir}/plugins/calendar/cache/nested`);
    await adapter.mkdir(`${configDir}/backups`);
    await adapter.write(`${configDir}/app.json`, "{}");
    await adapter.write(`${configDir}/themes/Minimal/theme.css`, "body {}");
    await adapter.write(`${configDir}/snippets/custom.css`, "p {}");
    await adapter.write(`${configDir}/plugins/synch/manifest.json`, "{}");
    await adapter.write(`${configDir}/plugins/synch/data.json`, "{}");
    await adapter.write(`${configDir}/plugins/calendar/manifest.json`, "{}");
    await adapter.write(`${configDir}/plugins/calendar/data.json`, "{}");
    await adapter.write(`${configDir}/plugins/calendar/cache/index.bin`, "x");
    await adapter.write(`${configDir}/plugins/calendar/cache/nested/chunk.bin`, "y");
    await adapter.write(`${configDir}/backups/old.json`, "{}");

    const listSpy = vi.spyOn(adapter, "list");

    // Default rules: communityPluginFiles=false, communityPluginData=false, themesAndSnippets=true
    const defaultSource = new ObsidianVaultConfigSource(plugin, () => ({
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
      enabled: true,
    }));
    const defaultFiles = await defaultSource.listFiles();
    expect(defaultFiles.map(file => file.path).sort()).toEqual([
      `${configDir}/app.json`,
      `${configDir}/snippets/custom.css`,
      `${configDir}/themes/Minimal/theme.css`,
    ]);
    const defaultListedFolders = listSpy.mock.calls.map(([folder]) => folder);
    expect(defaultListedFolders).not.toContain(`${configDir}/plugins`);
    expect(defaultListedFolders).not.toContain(`${configDir}/plugins/synch`);
    expect(defaultListedFolders).not.toContain(`${configDir}/plugins/calendar`);
    expect(defaultListedFolders).not.toContain(`${configDir}/backups`);

    listSpy.mockClear();

    // Plugin sync enabled: enters plugins/ and plugins/calendar/, never plugins/synch or depth-2 cache/
    const pluginsSource = new ObsidianVaultConfigSource(plugin, () => ({
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
      enabled: true,
      themesAndSnippets: false,
      communityPluginFiles: true,
      communityPluginData: true,
    }));
    const pluginFiles = await pluginsSource.listFiles();
    expect(pluginFiles.map(file => file.path).sort()).toEqual([
      `${configDir}/app.json`,
      `${configDir}/plugins/calendar/data.json`,
      `${configDir}/plugins/calendar/manifest.json`,
    ]);
    const pluginListedFolders = listSpy.mock.calls.map(([folder]) => folder);
    expect(pluginListedFolders).toContain(`${configDir}/plugins`);
    expect(pluginListedFolders).toContain(`${configDir}/plugins/calendar`);
    expect(pluginListedFolders).not.toContain(`${configDir}/plugins/synch`);
    expect(pluginListedFolders).not.toContain(`${configDir}/plugins/calendar/cache`);
    expect(pluginListedFolders).not.toContain(`${configDir}/plugins/calendar/cache/nested`);
    expect(pluginListedFolders).not.toContain(`${configDir}/themes`);
    expect(pluginListedFolders).not.toContain(`${configDir}/snippets`);
  });
});
