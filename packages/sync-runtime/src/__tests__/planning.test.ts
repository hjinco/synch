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
