import { describe, expect, it } from "vitest";
import { DEFAULT_SYNC_FILE_RULES } from "./file-rules";
import { DEFAULT_VAULT_CONFIG_SYNC_RULES } from "./vault-config-rules";
import {
  decideVaultPathSync,
  isForbiddenVaultPath,
  shouldApplyRemoteVaultPath,
  shouldUseLatestRemoteVaultConfig,
} from "./vault-path-policy";

const DEFAULT_CONFIG_DIR = ".obsidian";

const defaultRules = {
  fileRules: DEFAULT_SYNC_FILE_RULES,
  vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
  configDir: DEFAULT_CONFIG_DIR,
};

describe("decideVaultPathSync", () => {
  it("syncs normal vault files selected by file rules", () => {
    expect(decideVaultPathSync("Notes/daily.md", defaultRules).kind).toBe("sync");
  });

  it("syncs selected vault config files without treating disabled hidden paths as forbidden", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };

    expect(decideVaultPathSync(".obsidian/app.json", { ...defaultRules, vaultConfigRules }).kind).toBe(
      "sync",
    );
    expect(decideVaultPathSync(".assets/file.md", { ...defaultRules, vaultConfigRules }).kind).toBe(
      "ignore-local",
    );
  });

  it("does not let file rules bypass custom vault config rules", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: false };
    const configDir = ".obsidian-mobile";

    expect(
      decideVaultPathSync(".obsidian-mobile/app.json", {
        ...defaultRules,
        fileRules: { ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".obsidian-mobile"] },
        vaultConfigRules,
        configDir,
      }).kind,
    ).toBe("ignore-local");
    expect(
      decideVaultPathSync(".obsidian/app.json", { ...defaultRules, vaultConfigRules, configDir }).kind,
    ).toBe("ignore-local");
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
      decideVaultPathSync(".obsidian/app.json", { ...defaultRules, vaultConfigRules, configDir }).kind,
    ).toBe("ignore-local");
    expect(
      decideVaultPathSync(".obsidian/app.json", {
        ...defaultRules,
        fileRules: {
          ...DEFAULT_SYNC_FILE_RULES,
          includeOtherFiles: true,
          includedHiddenFolders: [".obsidian"],
        },
        vaultConfigRules,
        configDir,
      }).kind,
    ).toBe("sync");
    expect(
      decideVaultPathSync(".obsidian/app.json", {
        ...defaultRules,
        fileRules: {
          ...DEFAULT_SYNC_FILE_RULES,
          includeOtherFiles: true,
          includedHiddenFolders: [".obsidian"],
        },
      }).kind,
    ).toBe("ignore-local");
  });
});

describe("shouldApplyRemoteVaultPath", () => {
  it("does not apply a path that is incompatible with another platform", () => {
    expect(shouldApplyRemoteVaultPath("Notes/a:b.md", { ...defaultRules, configDir: ".obsidian" })).toBe(
      false,
    );
  });

  it("applies a tombstone for a previously synced incompatible path", () => {
    expect(shouldApplyRemoteVaultPath("Notes/a:b.md", defaultRules, { deleted: true })).toBe(true);
  });

  it("keeps normal remote files eligible while honoring vault config rules", () => {
    expect(shouldApplyRemoteVaultPath("Notes/daily.md", defaultRules)).toBe(true);
    expect(shouldApplyRemoteVaultPath(".obsidian/app.json", defaultRules)).toBe(false);
    expect(
      shouldApplyRemoteVaultPath(".obsidian/app.json", {
        ...defaultRules,
        vaultConfigRules: { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true },
      }),
    ).toBe(true);
  });

  it("does not apply inactive Obsidian config paths as generic remote files", () => {
    const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };
    const configDir = ".obsidian-mobile";

    expect(
      shouldApplyRemoteVaultPath(".obsidian/app.json", { ...defaultRules, vaultConfigRules, configDir }),
    ).toBe(false);
    expect(
      shouldApplyRemoteVaultPath(".obsidian-mobile/app.json", {
        ...defaultRules,
        vaultConfigRules,
        configDir,
      }),
    ).toBe(true);
  });

  it("applies explicitly included hidden folders from remote", () => {
    expect(
      shouldApplyRemoteVaultPath(".assets/image.png", {
        ...defaultRules,
        fileRules: { ...DEFAULT_SYNC_FILE_RULES, includedHiddenFolders: [".assets"] },
      }),
    ).toBe(true);
    expect(shouldApplyRemoteVaultPath(".assets/image.png", defaultRules)).toBe(false);
  });
});

describe("shouldUseLatestRemoteVaultConfig", () => {
  const vaultConfigRules = { ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true };

  it("uses latest-remote conflict handling only for enabled vault config paths", () => {
    expect(
      shouldUseLatestRemoteVaultConfig(".obsidian/graph.json", {
        vaultConfigRules,
        configDir: DEFAULT_CONFIG_DIR,
      }),
    ).toBe(true);
    expect(
      shouldUseLatestRemoteVaultConfig("Notes/daily.md", { vaultConfigRules, configDir: DEFAULT_CONFIG_DIR }),
    ).toBe(false);
    expect(
      shouldUseLatestRemoteVaultConfig(".obsidian/workspace.json", {
        vaultConfigRules,
        configDir: DEFAULT_CONFIG_DIR,
      }),
    ).toBe(false);
  });
});
