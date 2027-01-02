import { ApiRequestError } from "@synch/sync-client/http";
import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import {
  findButton,
  getCreatedElementTexts,
  getCreatedElements,
  getExtraButtonComponents,
  getOpenModals,
  getSettings,
  getTextComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import { IncorrectCurrentPasswordError, openChangeVaultPasswordModal } from "./change-password-modal";

beforeEach(resetObsidianMocks);

describe("change vault password modal", () => {
  it("renders visibility toggles, live 7-rule checklist, and recovery warning", async () => {
    void openChangeVaultPasswordModal(new App(), vi.fn(async () => {}));

    const [currentInput, newInput, confirmInput] = getTextComponents();
    const toggles = getExtraButtonComponents();
    const rules = getCreatedElements().filter((el) => el.classes.includes("synch-password-rule"));

    expect(toggles).toHaveLength(3);
    expect(rules).toHaveLength(7);
    expect(getCreatedElementTexts()).toContain(t("vault.passwordRecoveryWarning"));
    expect(findButton(t("vault.updatePassword"))?.disabled).toBe(true);

    expect(currentInput?.inputEl.type).toBe("password");
    expect(newInput?.inputEl.type).toBe("password");
    expect(confirmInput?.inputEl.type).toBe("password");

    await toggles[1]?.click();
    expect(newInput?.inputEl.type).toBe("text");
    expect(currentInput?.inputEl.type).toBe("password");
    expect(toggles[1]?.extraSettingsEl.getAttribute("aria-pressed")).toBe("true");
  });

  it("updates rule checklist live and enables submit only when all fields are valid", async () => {
    const onSubmit = vi.fn(async () => {});
    const result = openChangeVaultPasswordModal(new App(), onSubmit);

    const [currentInput, newInput, confirmInput] = getTextComponents();
    const submitButton = findButton(t("vault.updatePassword"));

    await currentInput?.change("old correct horse battery staple");
    await newInput?.change("vault-password");
    expect(newInput?.inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(currentInput?.inputEl.getAttribute("aria-invalid")).toBeNull();
    await confirmInput?.change("vault-password");
    expect(submitButton?.disabled).toBe(true);

    await newInput?.change("new correct horse battery staple");
    await confirmInput?.change("mismatch");
    expect(confirmInput?.inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(newInput?.inputEl.getAttribute("aria-invalid")).toBeNull();
    expect(submitButton?.disabled).toBe(true);

    await confirmInput?.change("new correct horse battery staple");
    expect(submitButton?.disabled).toBe(false);

    const rules = getCreatedElements().filter((el) => el.classes.includes("synch-password-rule"));
    expect(rules.every((el) => el.attributes["data-passed"] === "true")).toBe(true);

    await submitButton?.click();
    expect(onSubmit).toHaveBeenCalledWith({
      currentPassword: "old correct horse battery staple",
      newPassword: "new correct horse battery staple",
      confirmPassword: "new correct horse battery staple",
    });
    await expect(result).resolves.toBe(true);
  });

  it("keeps the modal open and links accessible inline error when current password is wrong", async () => {
    const onSubmit = vi.fn().mockRejectedValueOnce(new IncorrectCurrentPasswordError());
    const result = openChangeVaultPasswordModal(new App(), onSubmit);

    const [currentInput, newInput, confirmInput] = getTextComponents();
    const settings = getSettings();
    const currentSetting = settings.find((s) => s.nameEl.text === t("vault.currentPassword"))!;
    expect(currentInput?.inputEl.getAttribute("aria-labelledby")).toBe(currentSetting.nameEl.id);

    await currentInput?.change("wrong current password");
    await newInput?.change("new correct horse battery staple");
    await confirmInput?.change("new correct horse battery staple");
    const controls = [...getTextComponents(), ...getExtraButtonComponents()];
    const pending = findButton(t("vault.updatePassword"))?.click();
    expect(controls.every((control) => control.disabled)).toBe(true);
    await pending;
    expect(controls.every((control) => !control.disabled)).toBe(true);

    expect(getOpenModals()).toHaveLength(1);
    const errorEl = getCreatedElements().find((el) => el.classes.includes("synch-modal-error"));
    expect(errorEl?.text).toBe(t("vault.currentPasswordIncorrect"));
    expect(errorEl?.attributes.role).toBe("alert");
    expect(currentInput?.inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(newInput?.inputEl.getAttribute("aria-invalid")).toBeNull();
    expect(confirmInput?.inputEl.getAttribute("aria-invalid")).toBeNull();

    onSubmit.mockRejectedValueOnce(new ApiRequestError(403, "vault_access_denied", "Raw server error"));
    await findButton(t("vault.updatePassword"))?.click();
    expect(getCreatedElements().find((el) => el.classes.includes("synch-modal-error"))?.text)
      .toBe(t("error.code.vault_access_denied"));
    for (const input of getTextComponents()) {
      expect(input.inputEl.getAttribute("aria-invalid")).toBeNull();
    }

    getOpenModals().at(-1)?.close();
    await expect(result).resolves.toBe(false);
  });
});
