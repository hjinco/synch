import { describe, expect, it } from "vitest";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES, shouldSyncVaultConfigPath } from "./vault-config-rules";

const DEFAULT_CONFIG_DIR = ".obsidian";

describe("shouldSyncVaultConfigPath", () => {
  it("excludes all config paths when disabled", () => {
    expect(
      shouldSyncVaultConfigPath(".obsidian/app.json", DEFAULT_VAULT_CONFIG_SYNC_RULES, DEFAULT_CONFIG_DIR),
    ).toBe(false);
  });

  it("allows selected Obsidian configuration categories", () => {
    const syncRules = {
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
      enabled: true,
      communityPluginList: true,
      communityPluginFiles: true,
      communityPluginData: true,
    };

    for (const path of [
      ".obsidian/app.json",
      ".obsidian/appearance.json",
      ".obsidian/hotkeys.json",
      ".obsidian/core-plugins.json",
      ".obsidian/graph.json",
      ".obsidian/snippets/tweaks.css",
      ".obsidian/themes/theme.json",
      ".obsidian/plugins/calendar/manifest.json",
      ".obsidian/plugins/calendar/data.json",
    ]) {
      expect(shouldSyncVaultConfigPath(path, syncRules, DEFAULT_CONFIG_DIR)).toBe(true);
    }
  });

  it("does not let core plugin data override disabled root settings", () => {
    const rules = {
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
      enabled: true,
      mainSettings: false,
      appearance: false,
      hotkeys: false,
      corePluginList: false,
      communityPluginList: false,
      corePluginData: true,
    };
    for (const file of [
      "app.json",
      "appearance.json",
      "hotkeys.json",
      "core-plugins.json",
      "core-plugins-migration.json",
      "community-plugins.json",
    ]) {
      expect(shouldSyncVaultConfigPath(`.obsidian/${file}`, rules, DEFAULT_CONFIG_DIR)).toBe(false);
    }
    expect(shouldSyncVaultConfigPath(".obsidian/graph.json", rules, DEFAULT_CONFIG_DIR)).toBe(true);
  });

  it("keeps device-local and Synch-owned config files excluded", () => {
    const syncRules = {
      ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
      enabled: true,
      communityPluginFiles: true,
      communityPluginData: true,
    };

    for (const path of [
      ".obsidian/workspace.json",
      ".obsidian/workspace-mobile.json",
      ".obsidian/plugins/synch/manifest.json",
      ".obsidian/plugins/synch/main.js",
      ".obsidian/plugins/synch/styles.css",
      ".obsidian/plugins/synch/data.json",
    ]) {
      expect(shouldSyncVaultConfigPath(path, syncRules, DEFAULT_CONFIG_DIR)).toBe(false);
    }
  });

  it("uses the provided Vault#configDir", () => {
    const syncRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };

    expect(shouldSyncVaultConfigPath(".obsidian-mobile/app.json", syncRules, ".obsidian-mobile")).toBe(true);
    expect(shouldSyncVaultConfigPath(".obsidian/app.json", syncRules, ".obsidian-mobile")).toBe(false);
  });
});
