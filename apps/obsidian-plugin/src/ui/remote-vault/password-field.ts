import type { ExtraButtonComponent, Setting } from "obsidian";

import { t } from "../../i18n";

export function addPasswordRevealToggle(
  setting: Setting,
  inputEl: HTMLInputElement,
): ExtraButtonComponent {
  let revealed = false;
  let toggleButton!: ExtraButtonComponent;

  setting.settingEl.addClass("synch-password-field");
  setting.addExtraButton((button) => {
    toggleButton = button;
    button.extraSettingsEl.addClass("synch-password-toggle");

    const syncVisibility = (): void => {
      const label = t(revealed ? "vault.hidePassword" : "vault.showPassword");
      inputEl.type = revealed ? "text" : "password";
      button.setIcon(revealed ? "eye-off" : "eye");
      button.setTooltip(label);
      button.extraSettingsEl.setAttribute("aria-label", label);
      button.extraSettingsEl.setAttribute("aria-pressed", revealed ? "true" : "false");
    };

    syncVisibility();
    button.onClick(() => {
      revealed = !revealed;
      syncVisibility();
    });
  });

  return toggleButton;
}
