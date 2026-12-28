import { App, ButtonComponent, Setting } from "obsidian";
import { getServerDeployment } from "../../../config";
import { t } from "../../../i18n";
import { confirmDisconnectVault } from "../../modals/confirm-modal";
import type { SynchSettingsController } from "../controller";
import { DeletedFilesModal } from "../modals";
import type { ConflictRowSettingControls, RefreshSettings } from "./shared";

export function populateVaultManageSetting(
  setting: Setting,
  controller: SynchSettingsController,
): void {
  setting
    .setName(t("vault.manage"))
    .setDesc(t("vault.manageDesc"));

  const subscription = controller.getSubscriptionStatus();
  if (
    getServerDeployment(controller.getApiBaseUrl()) === "self_hosted" ||
    (subscription.state === "loaded" &&
      subscription.planId === "plus" &&
      subscription.active)
  ) {
    setting.addButton((button) =>
      button.setButtonText(t("sharing.title")).onClick(() => {
        void controller.openVaultSharing();
      }),
    );
  }

  setting.addButton((button) =>
    button.setButtonText(t("vault.manageRemote")).onClick(() => {
      controller.openRemoteVaultManagementPage();
    }),
  );
}

export function populateChangeVaultPasswordSetting(
  setting: Setting,
  controller: SynchSettingsController,
): void {
  setting
    .setName(t("vault.changePassword"))
    .setDesc(t("vault.changePasswordDesc"))
    .addButton((button) =>
      button.setButtonText(t("vault.changePassword")).onClick(() => {
        void controller.changeVaultPassword();
      }),
    );
}

export function populateRemoteVaultSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): void {
  setting
    .setName(t("vault.remote"))
    .setDesc(controller.getRemoteVaultStatusLabel());
  addVaultDisconnectButton(setting, app, controller, refresh);
}

export function addVaultDisconnectButton(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): void {
  setting
    .addButton((button) =>
      button
        .setButtonText(t("sync.disconnect"))
        .setDestructive()
        .onClick(async () => {
          if (!(await confirmDisconnectVault(app))) {
            return;
          }
          await controller.disconnectRemoteVault();
          refresh();
        }),
    );
}

export function populateSyncConflictsSetting(
  setting: Setting,
  controller: SynchSettingsController,
): ConflictRowSettingControls {
  let countBadgeEl: HTMLElement | null = null;
  let openButton: ButtonComponent | null = null;

  setting
    .setName(t("conflict.header"))
    .addButton((button) => {
      openButton = button;
      button.setButtonText(t("conflict.openPane")).onClick(() => {
        void controller.openConflictPane();
      });
    });

  const refreshConflictCount = (): void => {
    const count = Math.max(0, controller.getConflictCount());
    setting.setDesc(
      count > 0
        ? t("conflict.settingsCount", { count })
        : t("conflict.settingsEmpty"),
    );
    if (count > 0) {
      if (!countBadgeEl) {
        countBadgeEl = setting.nameEl.createSpan({
          cls: "synch-settings-conflict-count",
        });
      }
      countBadgeEl.setText(String(count));
    } else if (countBadgeEl) {
      countBadgeEl.remove();
      countBadgeEl = null;
    }
    openButton?.buttonEl.toggleClass("mod-cta", count > 0);
  };

  refreshConflictCount();
  return { refreshConflictCount };
}

export function populateVersionHistorySetting(
  setting: Setting,
  controller: SynchSettingsController,
): void {
  setting
    .setName(t("version.header"))
    .setDesc(t("vault.versionHistoryDesc"))
    .addButton((button) =>
      button.setButtonText(t("vault.openVersionHistory")).onClick(() => {
        void controller.openVersionHistoryPane();
      }),
    );
}

function openDeletedFilesModal(
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): void {
  new DeletedFilesModal(app, {
    listDeletedFiles: async (before, limit) =>
      await controller.listDeletedFiles(before, limit),
    previewDeletedFile: async (entryId, fallbackPath) =>
      await controller.previewDeletedFile(entryId, fallbackPath),
    restoreDeletedFiles: async (files) => {
      const result = await controller.restoreDeletedFiles(files);
      refresh();
      return result;
    },
    purgeDeletedFiles: async (files) => {
      const result = await controller.purgeDeletedFiles(files);
      refresh();
      return result;
    },
  }).open();
}

export function populateDeletedFilesSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): void {
  setting
    .setName(t("deleted.header"))
    .setDesc(t("vault.deletedFilesDesc"))
    .addButton((button) =>
      button.setButtonText(t("vault.viewDeletedFiles")).onClick(() => {
        openDeletedFilesModal(app, controller, refresh);
      }),
    );
}
