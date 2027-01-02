import { App, type ButtonComponent, Setting } from "obsidian";
import { t } from "../../../i18n";
import { confirmSignOut } from "../../modals/confirm-modal";
import type { SynchSettingsController } from "../controller";
import { RefreshSettings } from "./shared";

export function populateAuthenticationSetting(
  authSetting: Setting,
  app: App,
  controller: SynchSettingsController,
  isDeviceLoginInProgress: boolean,
  refresh: RefreshSettings,
  setSignInButton?: (button: ButtonComponent) => void,
): void {
  void controller.ensureAuthDisplayName();
  authSetting
    .setName(t("authentication"))
    .setDesc(controller.getAuthStatusLabel());

  if (!controller.hasAuthenticatedSession()) {
    if (isDeviceLoginInProgress) {
      authSetting.addButton((button) =>
        button
          .setButtonText(t("auth.openSignInAgain"))
          .onClick(async () => {
            await controller.beginDeviceLogin();
            refresh();
          }),
      );
      authSetting.addButton((button) =>
        button.setButtonText(t("cancel")).onClick(() => {
          controller.cancelDeviceLogin();
          refresh();
        }),
      );
    } else {
      authSetting.addButton((button) => {
        setSignInButton?.(button);
        button
          .setButtonText(t("auth.signInOnThisDevice"))
          .setDisabled(controller.isChangingApiServer())
          .onClick(async () => {
            await controller.beginDeviceLogin();
            refresh();
          });
      });
    }
  } else {
    authSetting.addButton((button) =>
      button
        .setButtonText(t("auth.signOut"))
        .setDestructive()
        .onClick(async () => {
          if (!(await confirmSignOut(app))) {
            return;
          }
          await controller.signOutDevice();
          refresh();
        }),
    );
  }
}
