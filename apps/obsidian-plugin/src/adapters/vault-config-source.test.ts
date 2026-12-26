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
