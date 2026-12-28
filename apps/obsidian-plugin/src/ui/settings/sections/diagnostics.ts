import type { Setting } from "obsidian";
import { t } from "../../../i18n";
import type { SynchSettingsController } from "../controller";

export function populateSyncDiagnosticsSetting(
  setting: Setting,
  controller: SynchSettingsController,
): void {
  setting
    .setDesc(t("diagnostics.desc"))
    .addToggle(toggle => toggle.setValue(controller.isRecordingSyncLogs()).onChange(enabled => {
      controller.setRecordingSyncLogs(enabled);
      toggle.setValue(controller.isRecordingSyncLogs());
    }))
    .addButton(button => button.setButtonText(t("diagnostics.open")).onClick(() => controller.openSyncLogs()));
}
