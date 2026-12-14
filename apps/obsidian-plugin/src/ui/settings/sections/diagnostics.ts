import { App, type PluginManifest, Setting } from "obsidian";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import { DiagnosticsModal } from "../diagnostics-modal";
import { SyncLogsModal } from "../sync-logs-modal";
import { SyncDiagnosticsSettingControls } from "./shared";

export function populateSyncDiagnosticsSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
): SyncDiagnosticsSettingControls {
  let displayedCount = controller.getSyncLogCount();
  setting
    .setName(t("diagnostics.header"))
    .setDesc(t("diagnostics.desc", { count: displayedCount }))
    .addButton((button) =>
      button.setButtonText(t("diagnostics.open")).onClick(() => {
        new SyncLogsModal(app, {
          getSyncLogs: () => controller.getSyncLogs(),
          clearSyncLogs: () => controller.clearSyncLogs(),
          subscribeSyncLogs: (listener) => controller.subscribeSyncLogs(listener),
        }).open();
      }),
    );

  return {
    refreshSyncLogs(): void {
      const count = controller.getSyncLogCount();
      if (count === displayedCount) return;
      displayedCount = count;
      setting.setDesc(t("diagnostics.desc", { count }));
    },
  };
}

export function populateDiagnosticChecksSetting(setting: Setting, app: App, manifest: PluginManifest): void {
  setting.setName(t("checks.title")).setDesc(t("checks.explain"))
    .addButton(button => button.setButtonText(t("checks.run")).onClick(() => {
      new DiagnosticsModal(app, manifest).open();
    }));
}
