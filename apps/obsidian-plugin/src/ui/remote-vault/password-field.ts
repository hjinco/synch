import { setIcon, type ExtraButtonComponent, type Setting } from "obsidian";
import {
  evaluateVaultPasswordRules,
  type VaultPasswordRuleCheck,
  type VaultPasswordRuleCode,
} from "@synch/vault-crypto";

import { t } from "../../i18n";

function formatRuleLabel(rule: VaultPasswordRuleCheck): string {
  switch (rule.code) {
    case "required":
      return t("vault.passwordRuleRequired");
    case "outer_spaces":
      return t("vault.passwordRuleOuterSpaces");
    case "min_length":
      return t("vault.passwordRuleMinLength", { count: rule.count ?? 12 });
    case "max_length":
      return t("vault.passwordRuleMaxLength", { count: rule.count ?? 256 });
    case "too_weak":
      return t("vault.passwordRuleTooWeak");
    case "repeated_character":
      return t("vault.passwordRuleRepeated");
    case "simple_sequence":
      return t("vault.passwordRuleSequence");
  }
}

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

export interface PasswordRulesChecklistHandle {
  update(password: string): void;
}

export function createPasswordRulesChecklist(
  containerEl: HTMLElement,
): PasswordRulesChecklistHandle {
  const listEl = containerEl.createEl("ul", { cls: "synch-password-rules" });
  listEl.setAttribute("aria-label", t("vault.passwordRulesLabel"));

  const items = new Map<
    VaultPasswordRuleCode,
    { itemEl: HTMLElement; iconEl: HTMLElement }
  >();

  for (const rule of evaluateVaultPasswordRules("")) {
    const itemEl = listEl.createEl("li", { cls: "synch-password-rule" });
    itemEl.setAttribute("data-rule", rule.code);
    itemEl.setAttribute("data-passed", "false");
    const iconEl = itemEl.createSpan({ cls: "synch-password-rule-icon" });
    iconEl.setAttribute("aria-hidden", "true");
    setIcon(iconEl, "circle");
    itemEl.createSpan({
      cls: "synch-password-rule-label",
      text: formatRuleLabel(rule),
    });
    items.set(rule.code, { itemEl, iconEl });
  }

  return {
    update(password: string): void {
      for (const rule of evaluateVaultPasswordRules(password)) {
        const entry = items.get(rule.code);
        if (!entry) continue;
        entry.itemEl.setAttribute("data-passed", rule.passed ? "true" : "false");
        entry.itemEl.toggleClass("is-passed", rule.passed);
        setIcon(entry.iconEl, rule.passed ? "check-circle" : "circle");
      }
    },
  };
}

export function createPasswordRecoveryWarning(containerEl: HTMLElement): HTMLElement {
  const warningEl = containerEl.createDiv({ cls: "synch-password-warning" });
  warningEl.setAttribute("role", "note");
  const iconEl = warningEl.createSpan({ cls: "synch-password-warning-icon" });
  iconEl.setAttribute("aria-hidden", "true");
  setIcon(iconEl, "shield");
  warningEl.createEl("p", {
    cls: "synch-password-warning-text",
    text: t("vault.passwordRecoveryWarning"),
  });
  return warningEl;
}
