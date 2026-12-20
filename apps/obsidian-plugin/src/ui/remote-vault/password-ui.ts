import { setIcon, type Setting } from "obsidian";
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

export function attachPasswordVisibilityToggle(
  setting: Setting,
  inputEl: HTMLInputElement,
): HTMLButtonElement {
  setting.settingEl.addClass("synch-password-setting");
  const toggleBtn = setting.controlEl.createEl("button", {
    cls: "clickable-icon synch-password-toggle",
  });
  toggleBtn.setAttribute("type", "button");
  let visible = false;

  const syncState = (): void => {
    inputEl.type = visible ? "text" : "password";
    const label = t(visible ? "vault.hidePassword" : "vault.showPassword");
    toggleBtn.setAttribute("aria-label", label);
    toggleBtn.setAttribute("aria-pressed", visible ? "true" : "false");
    setIcon(toggleBtn, visible ? "eye-off" : "eye");
  };

  toggleBtn.addEventListener("click", () => {
    visible = !visible;
    syncState();
  });

  syncState();
  return toggleBtn;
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
        if (rule.passed) {
          entry.itemEl.addClass("is-passed");
        } else {
          entry.itemEl.removeClass("is-passed");
        }
        setIcon(entry.iconEl, rule.passed ? "check-circle" : "circle");
      }
    },
  };
}

export function createSoloPasswordWarning(containerEl: HTMLElement): HTMLElement {
  const warningEl = containerEl.createDiv({ cls: "synch-password-warning" });
  warningEl.setAttribute("role", "note");
  const iconEl = warningEl.createSpan({ cls: "synch-password-warning-icon" });
  iconEl.setAttribute("aria-hidden", "true");
  setIcon(iconEl, "shield");
  warningEl.createEl("p", {
    cls: "synch-password-warning-text",
    text: t("vault.soloPasswordWarning"),
  });
  return warningEl;
}
