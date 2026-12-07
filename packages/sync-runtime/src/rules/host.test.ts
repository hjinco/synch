import { expect, it } from "vitest";
import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
  getConflictOriginalPath,
  normalizeSyncConflictPolicy,
  normalizeSyncFileRules,
  normalizeVaultConfigSyncRules,
  normalizeVaultPath,
  shouldSyncPath,
  shouldSyncVaultConfigPath,
} from "../rules";
import { pathRules } from "../test-support/rules";

const rules = {
  configDir: ".obsidian",
  fileRules: DEFAULT_SYNC_FILE_RULES,
  vaultConfigRules: DEFAULT_VAULT_CONFIG_SYNC_RULES,
};

it("reads untyped host settings without coercing values or sharing default arrays", () => {
  const files = normalizeSyncFileRules({ includeImages: "false", includeAudio: false });
  expect(files).toEqual({ ...DEFAULT_SYNC_FILE_RULES, includeImages: true, includeAudio: false });
  expect(files.excludedFolders).not.toBe(DEFAULT_SYNC_FILE_RULES.excludedFolders);
  expect(files.includedHiddenFolders).not.toBe(DEFAULT_SYNC_FILE_RULES.includedHiddenFolders);
  expect(normalizeVaultConfigSyncRules({ enabled: true, communityPluginData: 1 })).toEqual({
    ...DEFAULT_VAULT_CONFIG_SYNC_RULES,
    enabled: true,
    communityPluginData: false,
  });
  expect(normalizeSyncConflictPolicy({ toString: () => "prefer-remote" })).toBe("conflict-copy");
  expect(normalizeSyncConflictPolicy("prefer-remote")).toBe("prefer-remote");
});

it("sorts normalized folders in the host locale before Rust prunes descendants", () => {
  const files = normalizeSyncFileRules({
    excludedFolders: ["Foo/Bar", null, " Foo ", 42, "Äpfel", "Bar", "가나다"],
    includedHiddenFolders: [".assets/raw", ".obsidian", ".assets", false],
  }, rules.configDir);
  expect(files.excludedFolders).toEqual(
    ["Foo", "Äpfel", "Bar", "가나다"].sort((a, b) => a.localeCompare(b)),
  );
  expect(files.includedHiddenFolders).toEqual([".assets"]);
});

it("passes current settings to Wasm and decodes the complete selection", () => {
  const config = { ...rules.vaultConfigRules };
  const path = ".obsidian/app.json";
  expect(shouldSyncPath("Notes/daily.md", rules.fileRules)).toBe(true);
  expect(shouldSyncVaultConfigPath(path, config, rules.configDir)).toBe(false);
  config.enabled = true;
  expect(shouldSyncVaultConfigPath(path, config, rules.configDir)).toBe(true);
  const managed = pathRules({ ...rules, vaultConfigRules: config });
  expect(managed.includes(path)).toBe(true);
  expect(managed.excludedByDevice(path)).toBe(false);
  expect(managed.acceptRemote(path)).toBe(true);
  expect(managed.preferRemote(path)).toBe(true);
  expect(pathRules(rules).acceptRemote("Notes/a:b.md")).toBe(false);
  expect(pathRules(rules).acceptRemote("Notes/a:b.md", true)).toBe(true);
});

it("decodes nullable conflict paths from Wasm", () => {
  expect(getConflictOriginalPath("note.md")).toBeNull();
  expect(getConflictOriginalPath("한글/😀.sync-conflict-20260424-001419.md")).toBe("한글/😀.md");
});

it("rejects unpaired UTF-16 surrogates before Wasm can alias another vault path", () => {
  expect(normalizeVaultPath("/😀/�.md/")).toBe("😀/�.md");
  expect(shouldSyncPath("😀/�.md", rules.fileRules)).toBe(true);
  expect(() => normalizeVaultPath("/\uDC00.md/")).toThrow("Invalid Unicode in vault path");
  expect(() => shouldSyncPath("😀/\uD800.md", rules.fileRules)).toThrow("Invalid Unicode in vault path");
  expect(() => getConflictOriginalPath("\uD800.sync-conflict-20261207-120000.md")).toThrow(
    "Invalid Unicode in vault path",
  );
  const selection = pathRules(rules);
  expect(() => selection.includes("\uD800.md")).toThrow("Invalid Unicode in vault path");
  expect(() => selection.acceptRemote("\uDC00.md")).toThrow("Invalid Unicode in vault path");
});
