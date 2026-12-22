import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import {
  findButton,
  getCreatedElementTexts,
  getCreatedElements,
  getDropdownComponents,
  getExtraButtonComponents,
  getOpenModals,
  getSettingDescriptions,
  getSettings,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import { openCreateRemoteVaultModal } from "./remote-vault-modals";

beforeEach(resetObsidianMocks);

describe("create vault modal", () => {
  it("disables create while password confirmation does not match", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const createButton = findButton("Create vault");
    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

    expect(createButton?.disabled).toBe(true);

    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("different horse battery staple");
    await backupToggle?.change(true);

    expect(createButton?.disabled).toBe(true);
  });

  it("disables create while password is too weak and updates live rule checklist", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const createButton = findButton("Create vault");
    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

    await passwordInput?.change("vault-password");
    await confirmPasswordInput?.change("vault-password");
    await backupToggle?.change(true);

    expect(createButton?.disabled).toBe(true);

    const rules = getCreatedElements().filter((el) => el.classes.includes("synch-password-rule"));
    expect(rules).toHaveLength(7);
    expect(rules.find((el) => el.attributes["data-rule"] === "too_weak")?.attributes["data-passed"]).toBe("false");
    expect(rules.find((el) => el.attributes["data-rule"] === "min_length")?.attributes["data-passed"]).toBe("true");
    expect(getCreatedElementTexts()).toContain(t("vault.soloPasswordWarning"));
  });

  it("toggles password visibility on password fields", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const toggles = getExtraButtonComponents();

    expect(toggles).toHaveLength(2);
    expect(passwordInput?.inputEl.type).toBe("password");
    expect(confirmPasswordInput?.inputEl.type).toBe("password");

    await toggles[0]?.click();
    expect(passwordInput?.inputEl.type).toBe("text");
    expect(confirmPasswordInput?.inputEl.type).toBe("password");

    await toggles[0]?.click();
    expect(passwordInput?.inputEl.type).toBe("password");
  });

  it("requires inline backup acknowledgment before submitting", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const createButton = findButton("Create vault");
    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("correct horse battery staple");
    expect(createButton?.disabled).toBe(true);

    await backupToggle?.change(true);
    expect(createButton?.disabled).toBe(false);
  });

  it.each([
    ["submits once required fields are valid, passwords match, and backup is acknowledged", "click"],
    ["submits when Enter is pressed in a text field after backup acknowledgment", "Enter"],
  ])("%s", async (_, submit) => {
    const modalResult = openCreateRemoteVaultModal(new App(), "Personal");

    const createButton = findButton("Create vault");
    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("correct horse battery staple");
    await backupToggle?.change(true);
    if (submit === "Enter") {
      await confirmPasswordInput?.pressKey("Enter");
    } else {
      await createButton?.click();
    }

    await expect(modalResult).resolves.toEqual({
      name: "Personal",
      password: "correct horse battery staple",
      confirmPassword: "correct horse battery staple",
    });
  });

  it("keeps the modal open and preserves inputs when onSubmit rejects", async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new Error("Vault name already exists"))
      .mockResolvedValueOnce(undefined);

    const modalResult = openCreateRemoteVaultModal(new App(), "Personal", [], onSubmit);

    const createButton = findButton("Create vault");
    const [nameInput, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

    await nameInput?.change("Team Vault");
    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("correct horse battery staple");
    await backupToggle?.change(true);
    await createButton?.click();

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(1);
    expect(
      getCreatedElements().some(
        (el) => el.classes.includes("synch-modal-error") && el.text === "Vault name already exists",
      ),
    ).toBe(true);

    // Retry without retyping password
    await nameInput?.change("Team Vault 2");
    await createButton?.click();

    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith({
      name: "Team Vault 2",
      password: "correct horse battery staple",
      confirmPassword: "correct horse battery staple",
    });
    await expect(modalResult).resolves.toEqual({
      name: "Team Vault 2",
      password: "correct horse battery staple",
      confirmPassword: "correct horse battery staple",
    });
  });

  it("prefills the vault name and shows plain unrecoverable-password guidance", () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const [nameInput] = getTextComponents();
    expect(nameInput?.value).toBe("Personal");
    expect(getCreatedElementTexts()).toContain(t("vault.createHint"));
    expect(getSettingDescriptions()).toContain(t("vault.passwordDescCreate"));
    expect(t("vault.createHint").toLowerCase()).not.toContain("wrap");
    expect(t("vault.passwordDescCreate").toLowerCase()).not.toContain("wrap");
  });

  it("toggles visibility and ARIA state independently for password and confirm password", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const [passwordToggle, confirmToggle] = getExtraButtonComponents();

    expect(passwordInput?.inputEl.type).toBe("password");
    expect(confirmPasswordInput?.inputEl.type).toBe("password");
    expect(passwordToggle?.icon).toBe("eye");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.showPassword"));
    expect(confirmToggle?.icon).toBe("eye");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.showPassword"));

    await passwordToggle?.click();
    expect(passwordInput?.inputEl.type).toBe("text");
    expect(passwordToggle?.icon).toBe("eye-off");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("true");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.hidePassword"));
    expect(confirmPasswordInput?.inputEl.type).toBe("password");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");

    await confirmToggle?.click();
    expect(confirmPasswordInput?.inputEl.type).toBe("text");
    expect(confirmToggle?.icon).toBe("eye-off");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("true");
    expect(confirmToggle?.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.hidePassword"));

    await passwordToggle?.click();
    expect(passwordInput?.inputEl.type).toBe("password");
    expect(passwordToggle?.icon).toBe("eye");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-pressed")).toBe("false");
    expect(passwordToggle?.extraSettingsEl.getAttribute("aria-label")).toBe(t("vault.showPassword"));
  });

  it("exposes accessible names, descriptions, and live error state across controls", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal", [
      { id: "org-1", name: "Acme" },
      { id: "org-2", name: "Beta" },
    ]);

    const settings = getSettings();
    const orgSetting = settings.find((s) => s.nameEl.text === t("sharing.organization"))!;
    const nameSetting = settings.find((s) => s.nameEl.text === t("vault.name"))!;
    const passwordSetting = settings.find((s) => s.nameEl.text === t("vault.password"))!;
    const confirmSetting = settings.find((s) => s.nameEl.text === t("vault.confirmPassword"))!;

    const orgDropdown = getDropdownComponents()[0]!;
    const [nameInput, passwordInput, confirmPasswordInput] = getTextComponents();

    expect(orgDropdown.selectEl.getAttribute("aria-labelledby")).toBe(orgSetting.nameEl.id);
    expect(orgDropdown.selectEl.getAttribute("aria-describedby")).toBeNull();

    expect(nameInput!.inputEl.getAttribute("aria-labelledby")).toBe(nameSetting.nameEl.id);
    expect(nameInput!.inputEl.getAttribute("aria-describedby")).toBe(nameSetting.descEl.id);

    expect(passwordInput!.inputEl.getAttribute("aria-labelledby")).toBe(passwordSetting.nameEl.id);
    expect(passwordInput!.inputEl.getAttribute("aria-describedby")).toBe(passwordSetting.descEl.id);
    expect(passwordInput!.inputEl.getAttribute("aria-invalid")).toBeNull();

    expect(confirmPasswordInput!.inputEl.getAttribute("aria-labelledby")).toBe(confirmSetting.nameEl.id);
    expect(confirmPasswordInput!.inputEl.getAttribute("aria-describedby")).toBe(confirmSetting.descEl.id);
    expect(confirmPasswordInput!.inputEl.getAttribute("aria-invalid")).toBeNull();

    const errorEl = getCreatedElements().find((el) => el.classes.includes("synch-modal-error"))!;
    expect(errorEl.attributes.role).toBe("alert");
    expect(errorEl.attributes["aria-atomic"]).toBe("true");
    expect(errorEl.attributes.id).toBeTruthy();

    await passwordInput!.change("correct horse battery staple");
    await confirmPasswordInput!.change("different horse battery staple");

    expect(passwordInput!.inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(confirmPasswordInput!.inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(passwordInput!.inputEl.getAttribute("aria-describedby")).toBe(
      `${passwordSetting.descEl.id} ${errorEl.attributes.id}`,
    );
    expect(confirmPasswordInput!.inputEl.getAttribute("aria-describedby")).toBe(
      `${confirmSetting.descEl.id} ${errorEl.attributes.id}`,
    );

    await confirmPasswordInput!.change("correct horse battery staple");

    expect(passwordInput!.inputEl.getAttribute("aria-invalid")).toBeNull();
    expect(confirmPasswordInput!.inputEl.getAttribute("aria-invalid")).toBeNull();
    expect(passwordInput!.inputEl.getAttribute("aria-describedby")).toBe(passwordSetting.descEl.id);
    expect(confirmPasswordInput!.inputEl.getAttribute("aria-describedby")).toBe(confirmSetting.descEl.id);
  });
});
