import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { afterEach, describe, expect, it, vi } from "bun:test";

import { t } from "../../i18n";
import {
  findButton,
  findLatestButton,
  getDropdownComponents,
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
  it("renders Max file size presets and updates controller on preset selection", async () => {
    const updateMaxFileSizeMb = vi.fn(async () => {});
    openConnectedFileSyncTab({
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, maxFileSizeMb: null }),
      updateMaxFileSizeMb,
    });

    expect(getSettingNames()).toContain(t("fileSync.maxSize"));
    const dropdown = getDropdownComponents().find((control) =>
      control.options.has("unlimited"),
    )!;
    expect(dropdown.value).toBe("unlimited");
    expect([...dropdown.options.keys()]).toEqual([
      "unlimited",
      "5",
      "25",
      "50",
      "100",
      "custom",
    ]);

    await dropdown.change("25");
    expect(updateMaxFileSizeMb).toHaveBeenCalledWith(25);

    await dropdown.change("unlimited");
    expect(updateMaxFileSizeMb).toHaveBeenLastCalledWith(null);
  });

  it("reveals custom max file size input, validates positive MB, and persists value", async () => {
    const updateMaxFileSizeMb = vi.fn(async () => {});
    openConnectedFileSyncTab({
      getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, maxFileSizeMb: null }),
      updateMaxFileSizeMb,
    });

    const dropdown = getDropdownComponents().find((control) =>
      control.options.has("unlimited"),
    )!;
    await dropdown.change("custom");

    expect(getSettingNames()).toContain(t("fileSync.maxSizeCustomLabel"));
    const input = getTextComponents().at(-1)!;
    await input.change("-5");
    await findLatestButton(t("done"))?.click();
    expect(updateMaxFileSizeMb).not.toHaveBeenCalled();

    await input.change("15");
    await findLatestButton(t("done"))?.click();
    expect(updateMaxFileSizeMb).toHaveBeenCalledWith(15);
  });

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
