import { Notice, Setting } from "obsidian";
import { getServerDeployment } from "../../../config";
import { t } from "../../../i18n";
import { labelSettingControl } from "../../accessible-form";
import { submitOnEnter } from "../../keyboard";
import type { SynchSettingsController } from "../controller";

export interface ApiBaseUrlSettingOptions {
  canChangeApiBaseUrl: boolean;
  hasConnectedRemoteVault: boolean;
  isDeviceLoginInProgress: boolean;
  showSelfHostedServerUrl: boolean;
  onShowSelfHostedServerUrlChange(value: boolean): void;
}

export function populateServerModeSetting(
  setting: Setting,
  controller: SynchSettingsController,
  options: ApiBaseUrlSettingOptions,
): void {
  const serverDescription = options.isDeviceLoginInProgress
    ? t("server.descFinishSignIn")
    : options.hasConnectedRemoteVault
      ? t("server.descDisconnectVault")
      : t("server.descDefault");

  setting
    .setName(t("server.mode"))
    .setDesc(serverDescription)
    .addToggle((toggle) =>
      toggle
        .setValue(options.showSelfHostedServerUrl)
        .setDisabled(!options.canChangeApiBaseUrl)
        .onChange(async (value) => {
          if (value) {
            options.onShowSelfHostedServerUrlChange(true);
            return;
          }

          try {
            await controller.updateApiBaseUrl("");
            new Notice(t("server.savedCloud"));
            options.onShowSelfHostedServerUrlChange(false);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            new Notice(t("server.saveFailed", { message }));
          }
        }),
    );
}

export function populateServerUrlSetting(
  setting: Setting,
  controller: SynchSettingsController,
  options: ApiBaseUrlSettingOptions,
): void {
  const apiBaseUrl = controller.getApiBaseUrl();
  const visibleApiBaseUrl =
    getServerDeployment(apiBaseUrl) === "official_cloud" ? "" : apiBaseUrl;
  let apiBaseUrlInput = visibleApiBaseUrl;
  let saving = false;
  let saveButton: { setDisabled(disabled: boolean): unknown } | null = null;
  const saveApiBaseUrl = async (): Promise<void> => {
    if (saving || !options.canChangeApiBaseUrl) return;
    saving = true;
    saveButton?.setDisabled(true);
    try {
      await controller.updateApiBaseUrl(apiBaseUrlInput);
      new Notice(t("server.saved"));
      options.onShowSelfHostedServerUrlChange(
        getServerDeployment(controller.getApiBaseUrl()) === "self_hosted",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(t("server.saveFailed", { message }));
    } finally {
      saving = false;
      saveButton?.setDisabled(!options.canChangeApiBaseUrl);
    }
  };

  setting
    .setName(t("server.url"))
    .setDesc(t("server.urlDesc"))
    .addText((text) => {
      labelSettingControl(setting, text.inputEl);
      text
        .setPlaceholder(t("server.placeholder"))
        .setValue(visibleApiBaseUrl)
        .setDisabled(!options.canChangeApiBaseUrl)
        .onChange((value) => {
          apiBaseUrlInput = value;
        });
      submitOnEnter(text.inputEl, saveApiBaseUrl);
    })
    .addButton((button) => {
      saveButton = button;
      button
        .setButtonText(t("save"))
        .setDisabled(!options.canChangeApiBaseUrl)
        .onClick(saveApiBaseUrl);
    });
}

export function populateImportSetupUriSetting(
  setting: Setting,
  controller: SynchSettingsController,
  canImport: boolean,
): void {
  setting
    .setName(t("setupUri.import"))
    .setDesc(t("setupUri.importDesc"))
    .addButton((button) =>
      button
        .setButtonText(t("setupUri.import"))
        .setDisabled(!canImport)
        .onClick(() => controller.openImportSetupUri()),
    );
}
