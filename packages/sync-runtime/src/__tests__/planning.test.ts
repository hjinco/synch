import { wasmRuntime } from "../wasm/runtime";
import type { VaultPathPolicyRules } from "../rules/types";
import { copyPathRules, selectPath } from "../rules/vault-path-policy";
import { expect, it } from "vitest";
it("applies changed device rules and a custom configuration directory", () => {
  const rules: VaultPathPolicyRules = {
    configDir: ".settings",
    fileRules: {
      includeImages: true, includeAudio: true, includeVideos: true, includePdf: true,
      includeOtherFiles: false, excludedFolders: ["Private"], includedHiddenFolders: [],
    },
    vaultConfigRules: {
      enabled: true, mainSettings: true, appearance: true, themesAndSnippets: true, hotkeys: true,
      corePluginList: true, corePluginData: true, communityPluginList: false,
      communityPluginFiles: false, communityPluginData: false,
    },
  };
  let snapshot = copyPathRules(rules);
  expect(selectPath("Private/a.md", snapshot).excludedByDevice).toBe(true);
  expect(selectPath(".settings/app.json", snapshot)).toMatchObject({ managedConfig: true, included: true });
  rules.fileRules.excludedFolders.length = 0;
  rules.vaultConfigRules.enabled = false;
  expect(selectPath("Private/a.md", snapshot).excludedByDevice).toBe(true);
  expect(selectPath(".settings/app.json", snapshot).included).toBe(true);
  snapshot = copyPathRules(rules);
  expect(selectPath(".settings/app.json", snapshot).included).toBe(false);
  expect(selectPath("Private/a.md", snapshot).included).toBe(true);
});

it("keeps deferred sequences and concurrent pull cursor advances above 32 bits", () => {
  const end = Number.MAX_SAFE_INTEGER;
  const { PullRun } = wasmRuntime();
  const pull = new PullRun(BigInt(end - 3), 1, false);
  try {
    expect(pull.page(BigInt(end), false, 1)).toBe("apply");
    expect(pull.applied(JSON.stringify({
      window: [end], deferred: [end],
      totals: { entriesApplied: 0, filesWritten: 0, filesDeleted: 0, conflictsCreated: 0 },
    }))).toBe(BigInt(end - 1));
    expect(pull.needsFinalCursor()).toBe(true);
    expect(JSON.parse(pull.finish(BigInt(end))).cursor).toBe(end);
  } finally {
    pull.free();
  }
});
