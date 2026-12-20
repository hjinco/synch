import { App } from "obsidian";
import { beforeEach, describe, expect, it } from "bun:test";

import {
  findButton,
  getCreatedElementTexts,
  getExtraButtonComponents,
  getSettingDescriptions,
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
});
