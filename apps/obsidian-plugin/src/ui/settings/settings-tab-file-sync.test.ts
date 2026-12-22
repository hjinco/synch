import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { afterEach, describe, expect, it, vi } from "bun:test";

import { t } from "../../i18n";
import {
  findButton,
  findLatestButton,
  getSettingDescriptions,
  getSettingNames,
  getTextComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { createSettingsTab } from "./__tests__/settings-tab-helpers";

afterEach(() => {
  resetObsidianMocks();
});

function openConnectedFileSyncTab(overrides: Parameters<typeof createSettingsTab>[0] = {}) {
  const tab = createSettingsTab({
    hasAuthenticatedSession: () => true,
    hasConnectedRemoteVault: () => true,
    ...overrides,
  });
  tab.open();
  return tab;
}

describe("SynchSettingTab file sync rules", () => {
  it("renders Ignore patterns row and opens modal to update excluded patterns", async () => {
    const updateExcludedPatterns = vi.fn(async () => {});
    openConnectedFileSyncTab({
      getSyncFileRules: () => ({
        ...DEFAULT_SYNC_FILE_RULES,
        excludedPatterns: ["*.tmp"],
      }),
      listVaultFilePaths: () => ["notes/a.md", "notes/scratch.tmp"],
      updateExcludedPatterns,
    });

    expect(getSettingNames()).toContain(t("ignorePatterns.header"));
    expect(getSettingDescriptions()).toContain(
      t("ignorePatterns.count", { count: 1 }),
    );

    // Click Manage on Ignore patterns (first Manage button in File sync group)
    const manageButton = findButton(t("manage"))!;
    await manageButton.click();

    const textarea = getTextComponents().at(-1)!;
    await textarea.change("*.tmp\n*.bak");
    await findLatestButton(t("done"))?.click();
    expect(updateExcludedPatterns).toHaveBeenCalledWith(["*.tmp", "*.bak"]);
  });
});
