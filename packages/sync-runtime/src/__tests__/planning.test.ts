import type { VaultPathPolicyRules } from "../rules/types";
import { pathRules } from "../test-support/rules";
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
  const selection = pathRules(rules);
  expect(selection.excludedByDevice("Private/a.md")).toBe(true);
  expect(selection.includes(".settings/app.json")).toBe(true);
  // Only managed config prefers the remote version.
  expect(selection.preferRemote(".settings/app.json")).toBe(true);
  rules.fileRules.excludedFolders.length = 0;
  rules.vaultConfigRules.enabled = false;
  expect(selection.includes(".settings/app.json")).toBe(false);
  expect(selection.includes("Private/a.md")).toBe(true);
  expect(selection.excludedByDevice("Private/a.md")).toBe(false);
});
