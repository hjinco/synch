import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "@synch/sync-runtime/rules";
import { describe, expect, it, vi } from "vitest";

import { createTestPlugin } from "../test-support/test-plugin";
import { ObsidianVaultConfigSource } from "./vault-config-source";

describe("ObsidianVaultConfigSource", () => {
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
