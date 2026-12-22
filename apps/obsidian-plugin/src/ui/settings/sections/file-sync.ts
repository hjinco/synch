import type { SyncFileRules } from "@synch/sync-runtime/rules";
import { App, Setting } from "obsidian";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import { FolderSelectionModal, IgnorePatternsModal } from "../modals";
import { RefreshSettings } from "./shared";

export type FolderRuleKind = "excluded" | "hidden";

interface FolderRuleConfig {
  headerKey: "excluded.header" | "hiddenFolders.header";
  countKey: "excluded.count" | "hiddenFolders.count";
  noneKey: "excluded.none" | "hiddenFolders.none";
  folderDescKey: "excluded.folderDesc" | "hiddenFolders.folderDesc";
  removeKey: "excluded.remove" | "hiddenFolders.remove";
  selectHintKey: "excluded.selectHint" | "hiddenFolders.selectHint";
  availableEmptyKey: "excluded.availableEmpty" | "hiddenFolders.availableEmpty";
  inheritedKey: "excluded.inherited" | "hiddenFolders.inherited";
  getFolders: (fileRules: SyncFileRules) => string[];
  loadAvailableFolders: (
    controller: SynchSettingsController,
  ) => string[] | Promise<string[]>;
  updateFolders: (
    controller: SynchSettingsController,
    paths: string[],
  ) => Promise<void>;
}

const FOLDER_RULE_CONFIGS: Record<FolderRuleKind, FolderRuleConfig> = {
  excluded: {
    headerKey: "excluded.header",
    countKey: "excluded.count",
    noneKey: "excluded.none",
    folderDescKey: "excluded.folderDesc",
    removeKey: "excluded.remove",
    selectHintKey: "excluded.selectHint",
    availableEmptyKey: "excluded.availableEmpty",
    inheritedKey: "excluded.inherited",
    getFolders: (fileRules) => fileRules.excludedFolders,
    loadAvailableFolders: (controller) =>
      controller.listSelectableExcludedFolderPaths(),
    updateFolders: (controller, paths) =>
      controller.updateExcludedFolders(paths),
  },
  hidden: {
    headerKey: "hiddenFolders.header",
    countKey: "hiddenFolders.count",
    noneKey: "hiddenFolders.none",
    folderDescKey: "hiddenFolders.folderDesc",
    removeKey: "hiddenFolders.remove",
    selectHintKey: "hiddenFolders.selectHint",
    availableEmptyKey: "hiddenFolders.availableEmpty",
    inheritedKey: "hiddenFolders.inherited",
    getFolders: (fileRules) => fileRules.includedHiddenFolders,
    loadAvailableFolders: (controller) =>
      controller.listSelectableIncludedHiddenFolderPaths(),
    updateFolders: (controller, paths) =>
      controller.updateIncludedHiddenFolders(paths),
  },
};

export function populateIgnorePatternsSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
): void {
  setting
    .setName(t("ignorePatterns.header"))
    .setDesc(
      fileRules.excludedPatterns.length > 0
        ? t("ignorePatterns.count", { count: fileRules.excludedPatterns.length })
        : t("ignorePatterns.none"),
    )
    .addButton((button) =>
      button.setButtonText(t("manage")).onClick(() => {
        new IgnorePatternsModal(app, {
          initialPatterns: fileRules.excludedPatterns,
          vaultFilePaths: controller.listVaultFilePaths(),
          onSubmit: async (patterns) => {
            await controller.updateExcludedPatterns(patterns);
            refresh();
          },
        }).open();
      }),
    );
}

export function populateFolderRuleSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
  kind: FolderRuleKind,
): void {
  const config = FOLDER_RULE_CONFIGS[kind];
  const folders = config.getFolders(fileRules);
  setting
    .setName(t(config.headerKey))
    .setDesc(
      folders.length > 0
        ? t(config.countKey, { count: folders.length })
        : t(config.noneKey),
    )
    .addButton((button) =>
      button.setButtonText(t("manage")).onClick(async () => {
        const availableFolders = await config.loadAvailableFolders(controller);
        new FolderSelectionModal(app, {
          availableFolders,
          initialSelection: folders,
          onSubmit: async (paths) => {
            await config.updateFolders(controller, paths);
            refresh();
          },
          labels: {
            header: t(config.headerKey),
            selectHint: t(config.selectHintKey),
            availableEmpty: t(config.availableEmptyKey),
            inherited: (parent) => t(config.inheritedKey, { parent }),
          },
        }).open();
      }),
    );
}

export function populateFolderRuleRow(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
  folder: string,
  kind: FolderRuleKind,
): void {
  const config = FOLDER_RULE_CONFIGS[kind];
  const folders = config.getFolders(fileRules);
  setting
    .setName(folder)
    .setDesc(t(config.folderDescKey))
    .addButton((button) =>
      button.setButtonText(t(config.removeKey)).onClick(async () => {
        await config.updateFolders(
          controller,
          folders.filter((value) => value !== folder),
        );
        refresh();
      }),
    );
}
