import { expect, it } from "bun:test";
import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
  filterSyncPaths,
  filterVaultConfigFolders,
  filterVaultConfigPaths,
  findConflictPaths,
  getConflictOriginalPath,
  isReservedSyncPath,
  isSyncableVaultPath,
  normalizeSyncConflictPolicy,
  normalizeSyncFileRules,
  normalizeVaultConfigSyncRules,
  normalizeVaultPath,
  shouldSyncPath,
  shouldSyncVaultConfigPath,
  vaultPathAliasKey,
} from "@synch/sync-runtime/rules";
import { createSyncEngine } from "@synch/sync-runtime/testing";
import { testPlatform, testSessionRuntime } from "../../support/platform";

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

it("reads only known settings and validates folder paths before converting UTF-16", () => {
  const settings = { includePdf: false, get unrelated() { throw new Error("unrelated setting"); } };
  expect(normalizeSyncFileRules(settings).includePdf).toBe(false);
  expect(() => normalizeSyncFileRules({ excludedFolders: ["bad\uD800"] }))
    .toThrow("Invalid Unicode in vault path");
});

it("filters a listing exactly like individually normalized vault paths", () => {
  const files = { ...rules.fileRules, excludedFolders: ["Skip"], includedHiddenFolders: [".notes"] };
  const paths = [
    "note.md", "Note.MD", ".notes/🌱.md", "새 폴더/노트.md", "Skip/note.md", "😀.pdf", ".other/file.md",
    "", " / ", "/ example.md /", ".obsidian/app.json", ".synch/key.md", "other.txt", "note.md",
  ];
  const expected = paths.map(name => {
    const normalized = normalizeVaultPath(name);
    return Number(!!normalized && shouldSyncPath(normalized, files, rules.configDir));
  });
  expect(paths.map(path => Number(isSyncableVaultPath(path, files, rules.configDir)))).toEqual(expected);
  expect([...filterSyncPaths(paths, files, rules.configDir)]).toEqual(expected);
  expect(filterSyncPaths([], files, rules.configDir).length).toBe(0);
  for (const invalid of ["\uD800", "\uDFFF"]) {
    expect(() => isSyncableVaultPath(invalid, files, rules.configDir)).toThrow("Invalid Unicode");
    expect(() => isSyncableVaultPath("note.md", files, invalid)).toThrow("Invalid Unicode");
    expect(() => filterSyncPaths([...paths, invalid], files, rules.configDir)).toThrow("Invalid Unicode");
    expect(() => filterSyncPaths(paths, files, invalid)).toThrow("Invalid Unicode");
  }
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

it("applies current config rules to individual writes and ordered listing batches", () => {
  const config = { ...rules.vaultConfigRules };
  const dir = ".settings";
  const paths = ["app.json", "workspace.json", "plugins/synch/data.json", "snippets/🌱.css", "app.json"]
    .map(name => `${dir}/${name}`);
  for (const enabled of [false, true]) {
    config.enabled = enabled;
    const expected = enabled ? [1, 0, 0, 1, 1] : [0, 0, 0, 0, 0];
    expect(paths.map(path => Number(shouldSyncVaultConfigPath(path, config, dir)))).toEqual(expected);
    expect([...filterVaultConfigPaths(paths, config, dir)]).toEqual(expected);
  }
  expect(() => filterVaultConfigPaths([...paths, "\uD800"], config, dir)).toThrow("Invalid Unicode");
  expect(() => filterVaultConfigPaths(paths, config, "\uDFFF")).toThrow("Invalid Unicode");
});

it("filters config folders in order with the same path validation as files", () => {
  const dir = ".settings";
  const folders = ["plugins", "plugins/🌿", "plugins/synch", "plugins/🌿/lib", "themes", "cache"]
    .map(name => `${dir}/${name}`);
  const config = { ...rules.vaultConfigRules, enabled: true };
  expect([...filterVaultConfigFolders(folders, config, dir)]).toEqual([0, 0, 0, 0, 1, 0]);
  config.communityPluginData = true;
  expect([...filterVaultConfigFolders(folders, config, dir)]).toEqual([1, 1, 0, 0, 1, 0]);
  expect(() => filterVaultConfigFolders([...folders, "\uD800"], config, dir)).toThrow("Invalid Unicode");
});

it("reads updated device rules from the host on the same runtime", async () => {
  const fileRules = { ...rules.fileRules, excludedFolders: ["Private"] };
  const vaultConfigRules = { ...rules.vaultConfigRules, enabled: true, mainSettings: true };
  const runtime = createSyncEngine(testPlatform({
    getConfigDir: () => ".settings",
    getSyncFileRules: () => fileRules,
    getVaultConfigSyncRules: () => vaultConfigRules,
  }));
  expect(runtime.shouldSyncPath("Private/a.md")).toBe(false);
  expect(runtime.shouldSyncPath(".settings/app.json")).toBe(true);
  fileRules.excludedFolders.length = 0;
  vaultConfigRules.enabled = false;
  expect(runtime.shouldSyncPath("Private/a.md")).toBe(true);
  expect(runtime.shouldSyncPath(".settings/app.json")).toBe(false);
  await runtime.dispose();
});

it("forwards the optional config directory to Wasm", () => {
  expect(isReservedSyncPath(".custom/app.json", ".custom")).toBe(true);
  expect(isReservedSyncPath(".custom/app.json")).toBe(false);
  expect(() => isReservedSyncPath("note.md", "\uD800")).toThrow("Invalid Unicode in vault path");
});

it("returns only conflict copies with their original indices and names", () => {
  const paths = [
    "a.md", "한글/😀.sync-conflict-20260424-001419.md", "x.sync-conflict-bad.md",
    "photo (conflict 00000000-0000-4000-8000-000000000123).png",
    "a.sync-conflict-20260424-001419-2.md", "한글/😀.sync-conflict-20260424-001419.md",
    ".sync-conflict-20260424-001419", "note (conflict broken).md",
  ];
  expect(findConflictPaths([])).toEqual([]);
  expect(findConflictPaths(paths)).toEqual(paths.flatMap((path, index) => {
    const original = getConflictOriginalPath(path);
    return original ? [[index, original]] : [];
  }));
  for (const invalid of ["\uD800", "\uDFFF"]) {
    expect(() => findConflictPaths([...paths, invalid])).toThrow("Invalid Unicode");
  }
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
  const runtime = testSessionRuntime();
  expect(() => runtime.shouldSyncPath("\uD800.md")).toThrow("Invalid Unicode in vault path");
});

it("matches the JS alias key for composed, decomposed and context-sensitive names", () => {
  for (const path of [" Notes/A.MD ", "한글/Cafe\u0301.md", "İ/ΟΣ/ΟΣΑ", "J\u030c", "😀/Straße"]) {
    expect(vaultPathAliasKey(path)).toBe(path.normalize("NFC").toLowerCase());
  }
  expect(() => vaultPathAliasKey("notes/\uD800")).toThrow("Invalid Unicode in vault path");
});

it("reuses immutable snapshots until file rules, config settings or the config directory change", async () => {
  let serializations = 0;
  let fileRules = {
    ...rules.fileRules, excludedFolders: ["Private"],
    toJSON() {
      serializations++;
      return { ...rules.fileRules, excludedFolders: this.excludedFolders };
    },
  };
  let config = rules.vaultConfigRules;
  let dir = ".obsidian";
  const runtime = createSyncEngine(testPlatform({
    immutableRuleSnapshots: true,
    getSyncFileRules: () => fileRules,
    getVaultConfigSyncRules: () => config,
    getConfigDir: () => dir,
  }));
  try {
    expect(runtime.shouldSyncPath("Private/note.md")).toBe(false);
    expect(runtime.shouldSyncPath(".obsidian/app.json")).toBe(false);
    expect(serializations).toBe(1);
    fileRules = { ...fileRules, excludedFolders: [] };
    expect(runtime.shouldSyncPath("Private/note.md")).toBe(true);
    config = { ...config, enabled: true, mainSettings: true };
    expect(runtime.shouldSyncPath(".obsidian/app.json")).toBe(true);
    dir = ".settings";
    expect(runtime.shouldSyncPath(".obsidian/app.json")).toBe(false);
    expect(runtime.shouldSyncPath(".settings/app.json")).toBe(true);
    expect(serializations).toBe(4);
  } finally {
    await runtime.dispose();
  }
});
