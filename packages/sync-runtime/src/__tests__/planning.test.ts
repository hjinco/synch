import type { VaultPathPolicyRules } from "../rules/types";
import { testSessionRuntime } from "../test-support/platform";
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
  const runtime = testSessionRuntime({ rules: () => JSON.stringify(rules) });
  expect(runtime.shouldSyncPath("Private/a.md")).toBe(false);
  expect(runtime.shouldSyncPath(".settings/app.json")).toBe(true);
  rules.fileRules.excludedFolders.length = 0;
  rules.vaultConfigRules.enabled = false;
  expect(runtime.shouldSyncPath(".settings/app.json")).toBe(false);
  expect(runtime.shouldSyncPath("Private/a.md")).toBe(true);
});
