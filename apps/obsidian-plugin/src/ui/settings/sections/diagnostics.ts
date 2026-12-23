import { App, Setting } from "obsidian";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import { SyncLogsModal } from "../sync-logs-modal";

export function populateSyncDiagnosticsSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
): void {
  setting.setDesc(t("diagnostics.desc")).addButton((button) =>
    button.setButtonText(t("diagnostics.open")).onClick(() => {
      new SyncLogsModal(app, {
        getSyncLogs: () => controller.getSyncLogs(),
        clearSyncLogs: () => controller.clearSyncLogs(),
        subscribeSyncLogs: (listener) => controller.subscribeSyncLogs(listener),
      }).open();
    }),
  );
}
