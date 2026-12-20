import { App, ButtonComponent, Notice, setIcon, setTooltip, Setting } from "obsidian";
import { isStorageFullStatus } from "../../../adapters/storage-warning";
import { getServerDeployment } from "../../../config";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import type { SynchBlockedSyncFile, SynchStorageDisplayState, SynchStorageStatus } from "../../contracts";
import {
  formatStorageDescription,
  formatSyncDescription,
  getStoragePercent,
  isBillingManagerRole,
  shouldShowSyncSpinner,
} from "../format";
import { openDeletedFilesModal } from "./remote-vault";
import {
  BlockedFileWarningControls,
  ProgressBarControl,
  RefreshSettings,
  StorageRowSettingControls,
  SyncRowSettingControls,
} from "./shared";

export function populateSyncPausedSetting(setting: Setting, message: string): void {
  setting.setName(t("sync.paused")).setDesc(message);
}

export function populateVaultConnectSetting(
  setting: Setting,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): void {
  setting
    .setName(t("sync.label"))
    .setDesc(t("sync.connectRemoteVault"))
    .addButton((button) =>
      button.setButtonText(t("vault.create")).onClick(async () => {
        await controller.createRemoteVaultFromPrompt();
        refresh();
      }),
    )
    .addButton((button) =>
      button.setButtonText(t("vault.connect")).onClick(async () => {
        await controller.connectRemoteVaultFromPrompt();
        refresh();
      }),
    );
}

export function populateSyncStatusSetting(
  syncSetting: Setting,
  controller: SynchSettingsController,
): SyncRowSettingControls {
  const getSyncDescription = (): string =>
    formatSyncDescription(
      controller.getSyncState(),
      controller.getSyncPercent(),
      controller.getSyncProgress(),
    );
  const initialSyncDescription = getSyncDescription();
  syncSetting.setName(t("sync.label")).setDesc(initialSyncDescription);
  syncSetting.descEl.empty();
  const syncDescriptionEl = syncSetting.descEl.createSpan({
    text: initialSyncDescription,
  });
  const refreshSyncDescription = (): void => {
    syncDescriptionEl.setText(getSyncDescription());
  };
  const blockedFileWarning = createBlockedFileWarningControls(syncSetting, controller);
  blockedFileWarning.refreshBlockedFileWarning();
  let spinnerEl: HTMLElement | null = null;
  const refreshSyncSpinner = (): void => {
    const shouldShow = shouldShowSyncSpinner(controller.getSyncState());
    if (shouldShow && !spinnerEl) {
      spinnerEl = syncSetting.nameEl.createSpan({
        cls: "synch-sync-spinner",
      });
      spinnerEl.setAttribute("aria-hidden", "true");
      setIcon(spinnerEl, "loader-circle");
      return;
    }

    if (!shouldShow && spinnerEl) {
      spinnerEl.remove();
      spinnerEl = null;
    }
  };
  refreshSyncSpinner();
  const setSyncEnabled = async (enabled: boolean): Promise<void> => {
    try {
      await controller.setSyncEnabled(enabled);
    } catch {
      new Notice(t(enabled ? "error.autoSyncResume" : "sync.pauseSaveFailed"));
    }
  };
  if (controller.hasUnsavedPause()) {
    syncSetting.addButton((button) =>
      button.setButtonText(t("sync.retryPauseSave")).onClick(() => setSyncEnabled(false)),
    );
  }
  const enabled = controller.isSyncEnabled();
  syncSetting.addButton((button) =>
    button
      .setButtonText(enabled ? t("sync.stop") : t("sync.start"))
      .onClick(() => setSyncEnabled(!enabled)),
  );
  if (controller.getSyncIntervalMs() > 0) {
    syncSetting.addButton((button) =>
      button
        .setButtonText(t("sync.now"))
        .setDisabled(!enabled)
        .onClick(async () => {
          await controller.syncNow();
        }),
    );
  }

  return {
    refreshSyncStatus(): void {
      refreshSyncDescription();
      refreshSyncSpinner();
    },
    refreshBlockedFileWarning: () => {
      blockedFileWarning.refreshBlockedFileWarning();
    },
  };
}

export function populateStorageStatusSetting(
  storageSetting: Setting,
  app: App,
  controller: SynchSettingsController,
  refresh: RefreshSettings,
): StorageRowSettingControls {
  let storageProgressBar: ProgressBarControl | null = null;
  let actionButtons: ButtonComponent[] = [];
  let resumeButton: ButtonComponent | null = null;
  let actionSignature = "";

  const formatRowDescription = (
    storageStatus: SynchStorageStatus | null,
    storageDisplayState: SynchStorageDisplayState,
  ): string => {
    const base = formatStorageDescription(storageStatus, storageDisplayState);
    const isOfficialCloud =
      getServerDeployment(controller.getApiBaseUrl()) === "official_cloud";
    const isBillingManager = isBillingManagerRole(controller.getOrganizationRole());
    if (storageDisplayState !== "normal" && isOfficialCloud && !isBillingManager) {
      return `${base} ${t("storage.askAdminToUpgrade")}`;
    }
    return base;
  };

  const syncActionButtons = (
    storageStatus: SynchStorageStatus | null,
    storageDisplayState: SynchStorageDisplayState,
  ): void => {
    const showActions = storageDisplayState !== "normal";
    const isOfficialCloud =
      getServerDeployment(controller.getApiBaseUrl()) === "official_cloud";
    const canUpgrade =
      showActions &&
      isOfficialCloud &&
      isBillingManagerRole(controller.getOrganizationRole());
    const showDeletedFiles = showActions;
    const showResumeSync =
      storageDisplayState === "needs_more_storage" ||
      (showActions && !controller.isSyncEnabled());
    const isOverLimit = storageStatus !== null && isStorageFullStatus(storageStatus);

    const nextSignature = `${canUpgrade}:${showDeletedFiles}:${showResumeSync}`;
    if (nextSignature !== actionSignature) {
      for (const button of actionButtons) {
        button.buttonEl.remove();
      }
      actionButtons = [];
      resumeButton = null;
      actionSignature = nextSignature;

      if (canUpgrade) {
        storageSetting.addButton((button) => {
          button
            .setButtonText(t("subscription.upgrade"))
            .setCta()
            .onClick(() => {
              controller.openUpgradePage();
            });
          actionButtons.push(button);
        });
      }

      if (showDeletedFiles) {
        storageSetting.addButton((button) => {
          button
            .setButtonText(t("storage.deletedFiles"))
            .onClick(() => {
              openDeletedFilesModal(app, controller, refresh);
            });
          actionButtons.push(button);
        });
      }

      if (showResumeSync) {
        storageSetting.addButton((button) => {
          button
            .setButtonText(t("storage.resumeSync"))
            .setDisabled(isOverLimit)
            .onClick(async () => {
              try {
                if (controller.isSyncEnabled()) {
                  await controller.syncNow();
                } else {
                  await controller.setSyncEnabled(true);
                }
              } catch {
                new Notice(t("error.autoSyncResume"));
              }
            });
          actionButtons.push(button);
          resumeButton = button;
        });
      }
      return;
    }

    resumeButton?.setDisabled(isOverLimit);
  };

  const storageStatus = controller.getStorageStatus();
  const storageDisplayState = controller.getStorageDisplayState();
  storageSetting
    .setName(t("storage.label"))
    .setDesc(formatRowDescription(storageStatus, storageDisplayState))
    .addProgressBar((progressBar) => {
      storageProgressBar = progressBar;
      progressBar.setValue(storageStatus ? getStoragePercent(storageStatus) : 0);
    });
  applyStorageDisplayState(storageSetting, storageDisplayState);
  syncActionButtons(storageStatus, storageDisplayState);

  return {
    refreshStorageStatus(): void {
      const nextStorageStatus = controller.getStorageStatus();
      const nextStorageDisplayState = controller.getStorageDisplayState();
      storageSetting.setDesc(
        formatRowDescription(nextStorageStatus, nextStorageDisplayState),
      );
      storageProgressBar?.setValue(
        nextStorageStatus ? getStoragePercent(nextStorageStatus) : 0,
      );
      applyStorageDisplayState(storageSetting, nextStorageDisplayState);
      syncActionButtons(nextStorageStatus, nextStorageDisplayState);
    },
  };
}

function applyStorageDisplayState(
  storageSetting: Setting,
  storageDisplayState: SynchStorageDisplayState,
): void {
  storageSetting.settingEl.toggleClass(
    "synch-storage-approaching",
    storageDisplayState === "approaching_limit",
  );
  storageSetting.settingEl.toggleClass(
    "synch-storage-warning",
    storageDisplayState === "near_limit",
  );
  storageSetting.settingEl.toggleClass(
    "synch-storage-needs-more",
    storageDisplayState === "needs_more_storage",
  );
}


function createBlockedFileWarningControls(
  syncSetting: Setting,
  controller: SynchSettingsController,
): BlockedFileWarningControls {
  let run = 0;
  let icon: HTMLElement | null = null;

  async function refresh(currentRun: number): Promise<void> {
    let blockedFiles: SynchBlockedSyncFile[];
    try {
      blockedFiles = await controller.listBlockedSyncFiles();
    } catch {
      return;
    }
    if (currentRun !== run) {
      return;
    }

    icon?.remove();
    icon = null;
    if (blockedFiles.length === 0) {
      return;
    }

    icon = syncSetting.descEl.createSpan({
      cls: "synch-sync-blocked-file-warning-icon",
    });
    icon.setAttribute("aria-hidden", "true");
    setIcon(icon, "triangle-alert");
    setTooltip(icon, t("sync.incompatiblePathBlockedCount", { count: blockedFiles.length }), {
      delay: 1,
      placement: "right",
    });
  }

  return {
    refreshBlockedFileWarning(): void {
      run += 1;
      void refresh(run);
    },
  };
}
