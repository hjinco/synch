import { App, type PluginManifest, Setting } from "obsidian";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";
import { DiagnosticsModal } from "../diagnostics-modal";
import { SyncLogsModal } from "../sync-logs-modal";

export function populateSyncDiagnosticsSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
): void {
  setting
    .setDesc(t("diagnostics.desc"))
    .addButton(button => button.setButtonText(t("diagnostics.open")).onClick(() => {
      new SyncLogsModal(app, {
        getSyncLogs: () => controller.getSyncLogs(),
        clearSyncLogs: () => controller.clearSyncLogs(),
        subscribeSyncLogs: listener => controller.subscribeSyncLogs(listener),
      }).open();
    }));
}

export function populateDiagnosticChecksSetting(setting: Setting, app: App, manifest: PluginManifest): void {
  setting
    .setDesc(t("checks.desc"))
    .addButton(button => button.setButtonText(t("checks.run")).onClick(() => {
      new DiagnosticsModal(app, manifest).open();
    }));
}
