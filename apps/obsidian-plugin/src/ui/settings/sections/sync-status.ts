import { App, ButtonComponent, Notice, setIcon, setTooltip, Setting } from "obsidian";
import { getServerDeployment } from "../../../config";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import type { SynchBlockedSyncFile, SynchStorageDisplayState } from "../../contracts";
import { formatStorageDescription, formatSyncDescription, getStoragePercent, shouldShowSyncSpinner } from "../format";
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
  const refreshSyncDisplayState = (): void => {
    syncSetting.settingEl.toggleClass(
      "synch-sync-server-paused",
      controller.getSyncState() === "server_paused",
    );
  };
  refreshSyncDisplayState();
  refreshSyncSpinner();
  const setSyncEnabled = async (enabled: boolean): Promise<void> => {
    try {
      await controller.setSyncEnabled(enabled);
    } catch {
      new Notice(t(enabled ? "error.autoSyncResume" : "sync.pauseSaveFailed"));
    }
  };
  if (controller.getSyncState() === "server_paused") {
    syncSetting.addButton((button) =>
      button.setButtonText(t("plugin.retryServer")).onClick(async () => {
        if (controller.isSyncEnabled()) {
          await controller.syncNow();
        } else {
          await setSyncEnabled(true);
        }
      }),
    );
  }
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
      refreshSyncDisplayState();
      refreshSyncSpinner();
    },
    refreshBlockedFileWarning: () => {
      blockedFileWarning.refreshBlockedFileWarning();
    },
  };
}

export function populateStorageStatusSetting(
  storageSetting: Setting,
  controller: SynchSettingsController,
  app?: App,
  refresh: RefreshSettings = () => {},
): StorageRowSettingControls {
  const storageStatus = controller.getStorageStatus();
  const storageDisplayState = controller.getStorageDisplayState();
  let storageProgressBar: ProgressBarControl | null = null;
  let recoveryButtons: ButtonComponent[] = [];
  let renderedButtonsKey = "";

  const syncRecoveryButtons = (displayState: SynchStorageDisplayState): void => {
    const isWarningOrOver =
      displayState === "near_limit" || displayState === "needs_more_storage";
    const canManageBilling =
      isWarningOrOver &&
      getServerDeployment(controller.getApiBaseUrl()) === "official_cloud" &&
      controller.getOrganizationRole() === "owner";
    const subscription = controller.getSubscriptionStatus();
    const billingAction = !canManageBilling
      ? "none"
      : subscription.state === "loaded" && subscription.active
        ? "manage"
        : "upgrade";
    const nextKey = isWarningOrOver ? `${displayState}:${billingAction}` : "normal";
    if (nextKey === renderedButtonsKey) {
      return;
    }

    for (const button of recoveryButtons) {
      button.buttonEl.remove();
    }
    recoveryButtons = [];
    renderedButtonsKey = nextKey;

    if (!isWarningOrOver) {
      return;
    }

    if (app) {
      storageSetting.addButton((button) => {
        button.setButtonText(t("vault.viewDeletedFiles")).onClick(() => {
          openDeletedFilesModal(app, controller, refresh);
        });
        recoveryButtons.push(button);
      });
    }

    if (!canManageBilling) {
      return;
    }

    if (subscription.state === "idle") {
      void controller.ensureSubscriptionStatusCheck();
    }

    if (billingAction === "manage") {
      storageSetting.addButton((button) => {
        button.setButtonText(t("subscription.manage")).onClick(() => {
          controller.openBillingManagementPage();
        });
        recoveryButtons.push(button);
      });
      return;
    }

    storageSetting.addButton((button) => {
      button
        .setButtonText(t("subscription.upgrade"))
        .setCta()
        .onClick(() => {
          controller.openUpgradePage();
        });
      recoveryButtons.push(button);
    });
  };

  storageSetting
    .setName(t("storage.label"))
    .setDesc(formatStorageDescription(storageStatus, storageDisplayState))
    .addProgressBar((progressBar) => {
      storageProgressBar = progressBar;
      progressBar.setValue(storageStatus ? getStoragePercent(storageStatus) : 0);
    });
  applyStorageDisplayState(storageSetting, storageDisplayState);
  syncRecoveryButtons(storageDisplayState);

  return {
    refreshStorageStatus(): void {
      const nextStorageStatus = controller.getStorageStatus();
      const nextStorageDisplayState = controller.getStorageDisplayState();
      storageSetting.setDesc(
        formatStorageDescription(nextStorageStatus, nextStorageDisplayState),
      );
      storageProgressBar?.setValue(
        nextStorageStatus ? getStoragePercent(nextStorageStatus) : 0,
      );
      applyStorageDisplayState(storageSetting, nextStorageDisplayState);
      syncRecoveryButtons(nextStorageDisplayState);
    },
  };
}

function applyStorageDisplayState(
  storageSetting: Setting,
  storageDisplayState: SynchStorageDisplayState,
): void {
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
