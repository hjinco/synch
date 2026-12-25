import { App } from "obsidian";
import { beforeEach, describe, expect, it } from "bun:test";

import {
  findButton,
  findLatestButton,
  getOpenModals,
  getCreatedElementTexts,
  getCreatedElements,
  getDropdownComponents,
  getExtraButtonComponents,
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

  it("keeps the form open when the backup prompt is cancelled", async () => {
    const result = openCreateRemoteVaultModal(new App(), "Personal");
    const [, password, confirmation] = getTextComponents();
    await password!.change("correct horse battery staple");
    await confirmation!.change("correct horse battery staple");

    const create = findButton(t("vault.create"))!;
    const pending = create.click();
    await findLatestButton(t("cancel"))!.click();
    await pending;

    expect(getOpenModals()).toHaveLength(1);
    expect(create.disabled).toBe(false);
    await findButton(t("cancel"))!.click();
    await expect(result).resolves.toBeNull();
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

  it("reveals each password independently and updates the accessible toggle state", async () => {
    void openCreateRemoteVaultModal(new App(), "Personal");
    const [, password, confirmation] = getTextComponents();
    const [toggle, confirmToggle] = getExtraButtonComponents();
    const control = toggle!.extraSettingsEl;
    expect(password!.inputEl.type).toBe("password");
    expect(control.getAttribute("aria-label")).toBe(t("vault.showPassword"));

    await toggle!.click();
    expect(password!.inputEl.type).toBe("text");
    expect(confirmation!.inputEl.type).toBe("password");
    expect(control.getAttribute("aria-pressed")).toBe("true");
    expect(control.getAttribute("aria-label")).toBe(t("vault.hidePassword"));

    await confirmToggle!.click();
    await toggle!.click();
    expect(confirmation!.inputEl.type).toBe("text");
    expect(password!.inputEl.type).toBe("password");
    expect(control.getAttribute("aria-pressed")).toBe("false");
    expect(control.getAttribute("aria-label")).toBe(t("vault.showPassword"));
  });
});
