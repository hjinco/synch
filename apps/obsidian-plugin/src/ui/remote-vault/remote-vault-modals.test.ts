import { App } from "obsidian";
import { beforeEach, describe, expect, it } from "bun:test";

import {
  findButton,
  getCreatedElementTexts,
  getCreatedElements,
  getDropdownComponents,
  getExtraButtonComponents,
  getSettingDescriptions,
  getSettings,
  getTextComponents,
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

    expect(createButton?.disabled).toBe(true);

    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("different horse battery staple");

    expect(createButton?.disabled).toBe(true);
  });

  it("disables create while password is too weak", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const createButton = findButton("Create vault");
    const [, passwordInput, confirmPasswordInput] = getTextComponents();

    await passwordInput?.change("vault-password");
    await confirmPasswordInput?.change("vault-password");

    expect(createButton?.disabled).toBe(true);
  });

  it.each([
    ["submits once required fields are valid and passwords match", "click"],
    ["submits when Enter is pressed in a text field", "Enter"],
  ])("%s", async (_, submit) => {
    const modalResult = openCreateRemoteVaultModal(new App(), "Personal");

    const createButton = findButton("Create vault");
    const [, passwordInput, confirmPasswordInput] = getTextComponents();

    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("correct horse battery staple");
    if (submit === "Enter") {
      await confirmPasswordInput?.pressKey("Enter");
    } else {
      void createButton?.click();
      await Promise.resolve();
    }

    expect(getCreatedElementTexts()).toContain(t("vault.backupHint"));
    await findButton("I backed up, create vault")?.click();

    await expect(modalResult).resolves.toEqual({
      name: "Personal",
      password: "correct horse battery staple",
      confirmPassword: "correct horse battery staple",
    });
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
    expect(getSettings().filter((row) => row.settingEl.classes.includes("synch-password-field"))).toHaveLength(2);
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
});
