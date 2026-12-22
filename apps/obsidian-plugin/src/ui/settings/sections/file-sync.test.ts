import type { SyncFileRules } from "@synch/sync-runtime/rules";
import { App, Setting } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { t } from "../../../i18n";
import {
  findLatestButton,
  getButtonComponents,
  getCreatedElementTexts,
  getOpenModals,
  getSettingDescriptions,
  getSettingNames,
  getToggleComponents,
  resetObsidianMocks,
} from "../../../test-stubs/obsidian";
import type { SynchSettingsController } from "../controller";
import { FolderSelectionModal } from "../modals";
import {
  populateFolderRuleRow,
  populateFolderRuleSetting,
  type FolderRuleKind,
} from "./file-sync";

function createSetting(): Setting {
  return new Setting({} as HTMLElement);
}

function createFileRules(overrides: Partial<SyncFileRules> = {}): SyncFileRules {
  return {
    includeImages: true,
    includeAudio: true,
    includeVideos: true,
    includePdf: true,
    includeOtherFiles: false,
    excludedFolders: [],
    includedHiddenFolders: [],
    excludedPatterns: [],
    ...overrides,
  };
}

function createController(
  overrides: Partial<SynchSettingsController> = {},
): SynchSettingsController {
  return {
    listSelectableExcludedFolderPaths: vi.fn(() => []),
    updateExcludedFolders: vi.fn(async () => {}),
    listSelectableIncludedHiddenFolderPaths: vi.fn(async () => []),
    updateIncludedHiddenFolders: vi.fn(async () => {}),
    ...overrides,
  } as unknown as SynchSettingsController;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("folder-rule setting builders", () => {
  beforeEach(resetObsidianMocks);

  describe.each([
    {
      kind: "excluded" as FolderRuleKind,
      header: () => t("excluded.header"),
      none: () => t("excluded.none"),
      count: (count: number) => t("excluded.count", { count }),
      folderDesc: () => t("excluded.folderDesc"),
      removeLabel: () => t("excluded.remove"),
      selectHint: () => t("excluded.selectHint"),
      availableEmpty: () => t("excluded.availableEmpty"),
      inherited: (parent: string) => t("excluded.inherited", { parent }),
      rulesWith: (folders: readonly string[]) =>
        createFileRules({ excludedFolders: [...folders] }),
      sampleFolders: ["Archive", "Private"],
      availableFolders: ["Archive", "Archive/2025", "Notes"],
    },
    {
      kind: "hidden" as FolderRuleKind,
      header: () => t("hiddenFolders.header"),
      none: () => t("hiddenFolders.none"),
      count: (count: number) => t("hiddenFolders.count", { count }),
      folderDesc: () => t("hiddenFolders.folderDesc"),
      removeLabel: () => t("hiddenFolders.remove"),
      selectHint: () => t("hiddenFolders.selectHint"),
      availableEmpty: () => t("hiddenFolders.availableEmpty"),
      inherited: (parent: string) => t("hiddenFolders.inherited", { parent }),
      rulesWith: (folders: readonly string[]) =>
        createFileRules({ includedHiddenFolders: [...folders] }),
      sampleFolders: [".github", ".vscode"],
      availableFolders: [".github", ".github/workflows", ".vscode"],
    },
  ])("$kind folder rules", (spec) => {
    it("renders empty description when no folders are configured", () => {
      const setting = createSetting();
      const controller = createController();
      const refresh = vi.fn();

      populateFolderRuleSetting(
        setting,
        new App(),
        controller,
        refresh,
        spec.rulesWith([]),
        spec.kind,
      );

      expect(getSettingNames()).toEqual([spec.header()]);
      expect(getSettingDescriptions()).toEqual([spec.none()]);
      expect(getButtonComponents().map((button) => button.text)).toEqual([t("manage")]);
    });

    it("renders count description when folders are configured", () => {
      const setting = createSetting();
      const controller = createController();
      const refresh = vi.fn();

      populateFolderRuleSetting(
        setting,
        new App(),
        controller,
        refresh,
        spec.rulesWith(spec.sampleFolders),
        spec.kind,
      );

      expect(getSettingNames()).toEqual([spec.header()]);
      expect(getSettingDescriptions()).toEqual([spec.count(spec.sampleFolders.length)]);
    });

    it("renders empty-state modal labels when no selectable folders exist", async () => {
      const setting = createSetting();
      const controller = createController();
      const refresh = vi.fn();

      populateFolderRuleSetting(
        setting,
        new App(),
        controller,
        refresh,
        spec.rulesWith([]),
        spec.kind,
      );

      await getButtonComponents()[0]?.click();

      expect(getOpenModals()).toHaveLength(1);
      expect(getOpenModals()[0]).toBeInstanceOf(FolderSelectionModal);
      expect(getCreatedElementTexts()).toContain(spec.selectHint());
      expect(getCreatedElementTexts()).toContain(spec.availableEmpty());
    });

    it("opens FolderSelectionModal with inherited labels and refreshes only after update resolves", async () => {
      const setting = createSetting();
      const updateDeferred = createDeferred();
      const updateExcludedFolders = vi.fn(() => updateDeferred.promise);
      const updateIncludedHiddenFolders = vi.fn(() => updateDeferred.promise);
      const controller = createController({
        listSelectableExcludedFolderPaths: vi.fn(() => [...spec.availableFolders]),
        listSelectableIncludedHiddenFolderPaths: vi.fn(async () => [...spec.availableFolders]),
        updateExcludedFolders,
        updateIncludedHiddenFolders,
      });
      const refresh = vi.fn();
      const [parentFolder, childFolder, otherFolder] = spec.availableFolders;

      populateFolderRuleSetting(
        setting,
        new App(),
        controller,
        refresh,
        spec.rulesWith([parentFolder]),
        spec.kind,
      );

      await getButtonComponents()[0]?.click();

      expect(getOpenModals()).toHaveLength(1);
      expect(getSettingNames()).toContain(parentFolder);
      expect(getSettingNames()).toContain(childFolder);
      expect(getSettingDescriptions()).toContain(spec.inherited(parentFolder));

      const toggles = getToggleComponents();
      expect(toggles[0]?.value).toBe(true);
      expect(toggles[1]?.value).toBe(true);
      expect(toggles[1]?.disabled).toBe(true);
      expect(toggles[2]?.value).toBe(false);

      await toggles[2]?.change(true);
      await findLatestButton(t("done"))?.click();

      const expectedUpdate =
        spec.kind === "excluded" ? updateExcludedFolders : updateIncludedHiddenFolders;
      expect(expectedUpdate).toHaveBeenCalledTimes(1);
      expect(expectedUpdate).toHaveBeenCalledWith(
        [parentFolder, otherFolder].sort((a, b) => a.localeCompare(b)),
      );
      expect(refresh).not.toHaveBeenCalled();

      updateDeferred.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("removes a folder row and refreshes only after controller update resolves", async () => {
      const setting = createSetting();
      const updateDeferred = createDeferred();
      const updateExcludedFolders = vi.fn(() => updateDeferred.promise);
      const updateIncludedHiddenFolders = vi.fn(() => updateDeferred.promise);
      const controller = createController({
        updateExcludedFolders,
        updateIncludedHiddenFolders,
      });
      const refresh = vi.fn();
      const [firstFolder, secondFolder] = spec.sampleFolders;

      populateFolderRuleRow(
        setting,
        controller,
        refresh,
        spec.rulesWith([firstFolder, secondFolder]),
        firstFolder,
        spec.kind,
      );

      expect(getSettingNames()).toEqual([firstFolder]);
      expect(getSettingDescriptions()).toEqual([spec.folderDesc()]);
      expect(getButtonComponents().map((button) => button.text)).toEqual([spec.removeLabel()]);

      const clickPromise = getButtonComponents()[0]!.click();
      const expectedUpdate =
        spec.kind === "excluded" ? updateExcludedFolders : updateIncludedHiddenFolders;
      expect(expectedUpdate).toHaveBeenCalledTimes(1);
      expect(expectedUpdate).toHaveBeenCalledWith([secondFolder]);
      expect(refresh).not.toHaveBeenCalled();

      updateDeferred.resolve();
      await clickPromise;

      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  it("awaits the async hidden folder loader before opening FolderSelectionModal", async () => {
    const setting = createSetting();
    const loadDeferred = createDeferred<string[]>();
    const listSelectableIncludedHiddenFolderPaths = vi.fn(() => loadDeferred.promise);
    const controller = createController({
      listSelectableIncludedHiddenFolderPaths,
    });
    const refresh = vi.fn();

    populateFolderRuleSetting(
      setting,
      new App(),
      controller,
      refresh,
      createFileRules({ includedHiddenFolders: [] }),
      "hidden",
    );

    const clickPromise = getButtonComponents()[0]!.click();
    expect(listSelectableIncludedHiddenFolderPaths).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(0);

    loadDeferred.resolve([".github"]);
    await clickPromise;

    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]).toBeInstanceOf(FolderSelectionModal);
    expect(getSettingNames()).toContain(".github");
  });
});
