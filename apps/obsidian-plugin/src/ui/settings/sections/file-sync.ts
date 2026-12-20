import type { SyncFileRules } from "@synch/sync-runtime/rules";
import { App, Setting } from "obsidian";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import {
  ExcludedFoldersModal,
  IgnorePatternsModal,
  IncludedHiddenFoldersModal,
} from "../modals";
import { RefreshSettings } from "./shared";

export const MAX_FILE_SIZE_PRESETS = [5, 25, 50, 100] as const;

export function isPresetMaxFileSize(value: number): boolean {
  return (MAX_FILE_SIZE_PRESETS as readonly number[]).includes(value);
}

export function populateMaxFileSizeSetting(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
  isCustom: boolean,
  setShowCustom: (value: boolean) => void,
): void {
  const currentValue = isCustom
    ? "custom"
    : fileRules.maxFileSizeMb === null
      ? "unlimited"
      : String(fileRules.maxFileSizeMb);

  setting
    .setName(t("fileSync.maxSize"))
    .setDesc(t("fileSync.maxSizeDesc"))
    .addDropdown((dropdown) => {
      dropdown.addOption("unlimited", t("fileSync.maxSizeUnlimited"));
      for (const preset of MAX_FILE_SIZE_PRESETS) {
        dropdown.addOption(String(preset), t("fileSync.maxSizeMb", { size: preset }));
      }
      dropdown.addOption("custom", t("fileSync.maxSizeCustom"));
      dropdown.setValue(currentValue);
      dropdown.onChange(async (value) => {
        if (value === "custom") {
          setShowCustom(true);
          refresh();
          return;
        }
        setShowCustom(false);
        const nextMb = value === "unlimited" ? null : Number(value);
        await controller.updateMaxFileSizeMb(nextMb);
        refresh();
      });
    });
}

export function populateCustomMaxFileSizeSetting(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
): void {
  let rawInput = fileRules.maxFileSizeMb !== null ? String(fileRules.maxFileSizeMb) : "";

  setting
    .setName(t("fileSync.maxSizeCustomLabel"))
    .setDesc(t("fileSync.maxSizeCustomDesc"));
  setting.settingEl.addClass("synch-max-size-custom-setting");

  const applyCustomValue = async (): Promise<void> => {
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      setting.setDesc(t("fileSync.maxSizeCustomInvalid"));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setting.setDesc(t("fileSync.maxSizeCustomInvalid"));
      return;
    }
    setting.setDesc(t("fileSync.maxSizeCustomDesc"));
    await controller.updateMaxFileSizeMb(parsed);
    refresh();
  };

  setting
    .addText((text) => {
      text
        .setPlaceholder(t("fileSync.maxSizeCustomPlaceholder"))
        .setValue(rawInput)
        .onChange((value) => {
          rawInput = value;
        });
      text.inputEl.type = "number";
      text.inputEl.setAttribute("min", "0.1");
      text.inputEl.setAttribute("step", "any");
      text.inputEl.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.key === "Enter" && !event.isComposing) {
          event.preventDefault();
          void applyCustomValue();
        }
      });
    })
    .addButton((button) =>
      button.setButtonText(t("done")).onClick(() => applyCustomValue()),
    );
}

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

export function populateExcludedFoldersSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
): void {
  setting
    .setName(t("excluded.header"))
    .setDesc(
      fileRules.excludedFolders.length > 0
        ? t("excluded.count", { count: fileRules.excludedFolders.length })
        : t("excluded.none"),
    )
    .addButton((button) =>
      button.setButtonText(t("manage")).onClick(() => {
        new ExcludedFoldersModal(app, {
          availableFolders: controller.listSelectableExcludedFolderPaths(),
          initialSelection: fileRules.excludedFolders,
          onSubmit: async (paths) => {
            await controller.updateExcludedFolders(paths);
            refresh();
          },
        }).open();
      }),
    );
}

export function populateExcludedFolderRow(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
  folder: string,
): void {
  setting
    .setName(folder)
    .setDesc(t("excluded.folderDesc"))
    .addButton((button) =>
      button.setButtonText(t("excluded.remove")).onClick(async () => {
        await controller.updateExcludedFolders(
          fileRules.excludedFolders.filter((value) => value !== folder),
        );
        refresh();
      }),
    );
}

export function populateHiddenFoldersSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
): void {
  setting
    .setName(t("hiddenFolders.header"))
    .setDesc(
      fileRules.includedHiddenFolders.length > 0
        ? t("hiddenFolders.count", {
            count: fileRules.includedHiddenFolders.length,
          })
        : t("hiddenFolders.none"),
    )
    .addButton((button) =>
      button.setButtonText(t("manage")).onClick(async () => {
        new IncludedHiddenFoldersModal(app, {
          availableFolders: await controller.listSelectableIncludedHiddenFolderPaths(),
          initialSelection: fileRules.includedHiddenFolders,
          onSubmit: async (paths) => {
            await controller.updateIncludedHiddenFolders(paths);
            refresh();
          },
        }).open();
      }),
    );
}

export function populateHiddenFolderRow(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
  fileRules: SyncFileRules,
  folder: string,
): void {
  setting
    .setName(folder)
    .setDesc(t("hiddenFolders.folderDesc"))
    .addButton((button) =>
      button.setButtonText(t("hiddenFolders.remove")).onClick(async () => {
        await controller.updateIncludedHiddenFolders(
          fileRules.includedHiddenFolders.filter((value) => value !== folder),
        );
        refresh();
      }),
    );
}
