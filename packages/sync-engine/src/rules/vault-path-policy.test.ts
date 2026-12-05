import { describe, expect, it } from "vitest";
import { DEFAULT_SYNC_FILE_RULES } from "./file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "./vault-config-rules";
import { isForbiddenVaultPath, selectPath } from "./vault-path-policy";

const DEFAULT_CONFIG_DIR = ".obsidian";

const defaultRules = {
  fileRules: DEFAULT_SYNC_FILE_RULES,
  vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
  configDir: DEFAULT_CONFIG_DIR,
};

describe("selectPath", () => {
  it("syncs normal vault files selected by file rules", () => {
    expect(selectPath("Notes/daily.md", defaultRules).included).toBe(true);
  });

  it("syncs selected vault config files without treating disabled hidden paths as forbidden", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };

    expect(selectPath(".obsidian/app.json", { ...defaultRules, vaultConfigRules }).included).toBe(
      true,
    );
    expect(selectPath(".assets/file.md", { ...defaultRules, vaultConfigRules }).included).toBe(
      false,
    );
  });

  it("does not let file rules bypass custom vault config rules", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: false };
    const configDir = ".obsidian-mobile";

    expect(
      selectPath(".obsidian-mobile/app.json", {
        ...defaultRules,
        fileRules: { ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".obsidian-mobile"] },
        vaultConfigRules,
        configDir,
      }).included,
    ).toBe(false);
    expect(
      selectPath(".obsidian/app.json", { ...defaultRules, vaultConfigRules, configDir }).included,
    ).toBe(false);
  });

  it("marks never-sync and device-local config paths as forbidden", () => {
    for (const path of [".git/config", ".obsidian/workspace.json", ".obsidian/plugins/synch/data.json"]) {
      expect(isForbiddenVaultPath(path, DEFAULT_CONFIG_DIR)).toBe(true);
    }
    expect(isForbiddenVaultPath(".obsidian/app.json", DEFAULT_CONFIG_DIR)).toBe(false);
  });

  it("treats inactive Obsidian config folders as unmanaged hidden paths", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const configDir = ".obsidian-mobile";

    for (const path of [".obsidian/app.json", ".obsidian/workspace.json", ".obsidian-mobile/app.json"]) {
      expect(isForbiddenVaultPath(path, configDir)).toBe(false);
    }
    expect(
      selectPath(".obsidian/app.json", { ...defaultRules, vaultConfigRules, configDir }).included,
    ).toBe(false);
    expect(
      selectPath(".obsidian/app.json", {
        ...defaultRules,
        fileRules: {
          ...DEFAULT_SYNC_FILE_RULES,
          includeOtherFiles: true,
          includedHiddenFolders: [".obsidian"],
        },
        vaultConfigRules,
        configDir,
      }).included,
    ).toBe(true);
    expect(
      selectPath(".obsidian/app.json", {
        ...defaultRules,
        fileRules: {
          ...DEFAULT_SYNC_FILE_RULES,
          includeOtherFiles: true,
          includedHiddenFolders: [".obsidian"],
        },
      }).included,
    ).toBe(false);
  });
});

describe("selectPath().acceptRemote", () => {
  it("does not apply a path that is incompatible with another platform", () => {
    expect(selectPath("Notes/a:b.md", { ...defaultRules, configDir: ".obsidian" }).acceptRemote).toBe(
      false,
    );
  });

  it("applies a tombstone for a previously synced incompatible path", () => {
    expect(selectPath("Notes/a:b.md", defaultRules, true).acceptRemote).toBe(true);
  });

  it("keeps normal remote files eligible while honoring vault config rules", () => {
    expect(selectPath("Notes/daily.md", defaultRules).acceptRemote).toBe(true);
    expect(selectPath(".obsidian/app.json", defaultRules).acceptRemote).toBe(false);
    expect(
      selectPath(".obsidian/app.json", {
        ...defaultRules,
        vaultConfigRules: { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true },
      }).acceptRemote,
    ).toBe(true);
  });

  it("does not apply inactive Obsidian config paths as generic remote files", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const configDir = ".obsidian-mobile";

    expect(
      selectPath(".obsidian/app.json", { ...defaultRules, vaultConfigRules, configDir }).acceptRemote,
    ).toBe(false);
    expect(
      selectPath(".obsidian-mobile/app.json", {
        ...defaultRules,
        vaultConfigRules,
        configDir,
      }).acceptRemote,
    ).toBe(true);
  });

  it("applies explicitly included hidden folders from remote", () => {
    expect(
      selectPath(".assets/image.png", {
        ...defaultRules,
        fileRules: { ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"] },
      }).acceptRemote,
    ).toBe(true);
    expect(selectPath(".assets/image.png", defaultRules).acceptRemote).toBe(false);
  });
});

describe("selectPath().preferRemote", () => {
  const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };

  it("uses latest-remote conflict handling only for enabled vault config paths", () => {
    expect(
      selectPath(".obsidian/graph.json", {
        ...defaultRules,
        vaultConfigRules,
      }).preferRemote,
    ).toBe(true);
    expect(
      selectPath("Notes/daily.md", { ...defaultRules, vaultConfigRules }).preferRemote,
    ).toBe(false);
    expect(
      selectPath(".obsidian/workspace.json", {
        ...defaultRules,
        vaultConfigRules,
      }).preferRemote,
    ).toBe(false);
  });
});
