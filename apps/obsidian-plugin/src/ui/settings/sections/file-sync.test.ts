import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { t } from "../../../i18n";
import {
  findButton,
  findLatestButton,
  getButtonComponents,
  getCreatedElementTexts,
  getOpenModals,
  getSettingDescriptions,
  getSettingNames,
  getSettings,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
} from "../../../test-stubs/obsidian";
import { nextTask, openConnectedSettingsTab } from "../__tests__/settings-tab-helpers";
import { FolderSelectionModal, IgnorePatternsModal } from "../modals";

function manageButton(index: number) {
  return getButtonComponents().filter(button => button.text === t("manage"))[index]!;
}

describe("folder rules in settings", () => {
  beforeEach(resetObsidianMocks);

  describe.each([
    {
      prefix: "excluded",
      rule: "excludedFolders",
      update: "updateExclusions",
      index: 0,
      available: ["Archive", "Archive/2025", "Notes"],
    },
    {
      prefix: "hiddenFolders",
      rule: "includedHiddenFolders",
      update: "updateIncludedHiddenFolders",
      index: 2,
      available: [".github", ".github/workflows", ".vscode"],
    },
  ] as const)("$rule", ({ prefix, rule, update, index, available }) => {
    const [parent, child, other] = available;

    it("shows an empty row and explains when no folders are available", async () => {
      openConnectedSettingsTab();
      const header = t(`${prefix}.header`);
      expect(getSettings().find(row => row.name === header)?.desc).toBe(t(`${prefix}.none`));

      await manageButton(index).click();

      expect(getOpenModals()).toHaveLength(1);
      expect(getOpenModals()[0]).toBeInstanceOf(FolderSelectionModal);
      expect(getOpenModals()[0]?.titleEl.text).toBe(header);
      expect(getCreatedElementTexts()).toContain(t(`${prefix}.selectHint`));
      expect(getCreatedElementTexts()).toContain(t(`${prefix}.availableEmpty`));
    });

    function openWithFolders(folders: string[]) {
      const saved = Promise.withResolvers<void>();
      const save = vi.fn(() => saved.promise);
      const tab = openConnectedSettingsTab({
        getSyncFileRules: () => ({ ...DEFAULT_SYNC_FILE_RULES, [rule]: folders }),
        listSelectableExcludedFolderPaths: () => rule === "excludedFolders" ? [...available] : [],
        listSelectableIncludedHiddenFolderPaths: async () => rule === "includedHiddenFolders" ? [...available] : [],
        [update]: save,
      });
      return { save, saved, refresh: vi.spyOn(tab, "refresh") };
    }

    it("marks inherited folders and refreshes only after saving the selection", async () => {
      const { save, saved, refresh } = openWithFolders([parent]);
      const firstToggle = getToggleComponents().length;
      await manageButton(index).click();

      expect(getOpenModals()).toHaveLength(1);
      expect(getSettingNames()).toContain(child);
      expect(getSettingDescriptions()).toContain(t(`${prefix}.inherited`, { parent }));
      const toggles = getToggleComponents().slice(firstToggle);
      expect(toggles.map(toggle => toggle.value)).toEqual([true, true, false]);
      expect(toggles[1]?.disabled).toBe(true);

      await toggles[2]!.change(true);
      await findLatestButton(t("done"))!.click();
      expect(save).toHaveBeenCalledTimes(1);
      const edited = [parent, other].sort((a, b) => a.localeCompare(b));
      if (rule === "excludedFolders") expect(save).toHaveBeenCalledWith(rule, [parent], edited);
      else expect(save).toHaveBeenCalledWith(edited);
      expect(refresh).not.toHaveBeenCalled();

      saved.resolve();
      await nextTask();
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("shows the count and refreshes only after removing a folder", async () => {
      const { save, saved, refresh } = openWithFolders([parent, other]);
      const rows = getSettings();
      expect(rows.find(row => row.name === t(`${prefix}.header`))?.desc).toBe(t(`${prefix}.count`, { count: 2 }));
      expect(rows.find(row => row.name === parent)?.desc).toBe(t(`${prefix}.folderDesc`));

      const click = findButton(t(`${prefix}.remove`))!.click();
      expect(save).toHaveBeenCalledTimes(1);
      if (rule === "excludedFolders") expect(save).toHaveBeenCalledWith(rule, [parent, other], [other]);
      else expect(save).toHaveBeenCalledWith([other]);
      expect(refresh).not.toHaveBeenCalled();

      saved.resolve();
      await click;
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  it("renders Ignore patterns row and refreshes only after saving updated patterns", async () => {
    const saved = Promise.withResolvers<void>();
    const updateExclusions = vi.fn(() => saved.promise);
    const tab = openConnectedSettingsTab({
      getSyncFileRules: () => ({
        ...DEFAULT_SYNC_FILE_RULES,
        excludedPatterns: ["*.tmp"],
      }),
      listVaultFilePaths: () => ["notes/a.md", "notes/scratch.tmp"],
      updateExclusions,
    });
    const refresh = vi.spyOn(tab, "refresh");

    expect(getSettingNames()).toContain(t("ignorePatterns.header"));
    expect(getSettings().find(row => row.name === t("ignorePatterns.header"))?.desc).toBe(
      t("ignorePatterns.count", { count: 1 }),
    );

    await manageButton(1).click();

    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]).toBeInstanceOf(IgnorePatternsModal);
    expect(getOpenModals()[0]?.titleEl.text).toBe(t("ignorePatterns.modalTitle"));

    const textarea = getTextComponents().at(-1)!;
    await textarea.change("*.tmp\n*.bak");
    await findLatestButton(t("done"))!.click();
    expect(updateExclusions).toHaveBeenCalledTimes(1);
    expect(updateExclusions).toHaveBeenCalledWith("excludedPatterns", ["*.tmp"], ["*.tmp", "*.bak"]);
    expect(refresh).not.toHaveBeenCalled();

    saved.resolve();
    await nextTask();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("waits for the hidden folder loader before opening the selection modal", async () => {
    const folders = Promise.withResolvers<string[]>();
    const load = vi.fn(() => folders.promise);
    openConnectedSettingsTab({ listSelectableIncludedHiddenFolderPaths: load });

    const click = manageButton(2).click();
    expect(load).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(0);

    folders.resolve([".github"]);
    await click;
    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]).toBeInstanceOf(FolderSelectionModal);
    expect(getSettingNames()).toContain(".github");
  });
});
