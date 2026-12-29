import { ApiRequestError } from "@synch/sync-client/http";
import { VaultCreationUnconfirmedError } from "@synch/sync-client/remote";
import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import {
  findButton,
  getOpenModals,
  getCreatedElementTexts,
  getCreatedElements,
  getDropdownComponents,
  getExtraButtonComponents,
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
    expect(getCreatedElementTexts()).toContain(t("vault.passwordRecoveryWarning"));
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

  it("blocks resubmission and explains how to check for a vault after a lost create response", async () => {
    const createRemoteVault = vi.fn().mockRejectedValue(new VaultCreationUnconfirmedError());
    const result = openCreateRemoteVaultModal(new App(), "Personal", [], {
      createRemoteVault, bootstrapRemoteVault: vi.fn(),
    });
    const [, password, confirm] = getTextComponents();
    await password?.change("correct horse battery staple");
    await confirm?.change("correct horse battery staple");
    await getToggleComponents()[0]?.change(true);
    const button = findButton(t("vault.create"))!;
    await button.click();
    expect(button.disabled).toBe(true);
    expect(getCreatedElements().find((el) => el.classes.includes("synch-modal-error"))?.text)
      .toBe(t("vault.creationUnconfirmed"));
    expect(password?.inputEl.getAttribute("aria-invalid")).toBeNull();
    await button.click();
    await confirm?.pressKey("Enter");
    expect(createRemoteVault).toHaveBeenCalledOnce();
    getOpenModals().at(-1)?.close();
    await expect(result).resolves.toBeNull();
  });

  it("keeps the modal open and preserves inputs when onSubmit rejects", async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new ApiRequestError(409, "vault_name_exists", "Vault name already exists"))
      .mockResolvedValueOnce(undefined);

    const modalResult = openCreateRemoteVaultModal(new App(), "Personal", [{ id: "org", name: "Acme" }], {
      createRemoteVault: onSubmit,
      bootstrapRemoteVault: vi.fn(),
    });

    const createButton = findButton("Create vault");
    const [nameInput, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

    await nameInput?.change("Team Vault");
    await passwordInput?.change("correct horse battery staple");
    await confirmPasswordInput?.change("correct horse battery staple");
    await backupToggle?.change(true);
    const controls = [...getTextComponents(), ...getExtraButtonComponents(), ...getToggleComponents(), getDropdownComponents()[0]!.selectEl];
    const pending = createButton?.click();
    expect(controls.every((control) => control.disabled)).toBe(true);
    await pending;
    expect(controls.every((control) => !control.disabled)).toBe(true);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(1);
    expect(
      getCreatedElements().some(
        (el) => el.classes.includes("synch-modal-error") && el.text === t("error.code.vault_name_exists"),
      ),
    ).toBe(true);

    // Retry without retyping password
    await nameInput?.change("Team Vault 2");
    await createButton?.click();

    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith({
      name: "Team Vault 2",
      organizationId: "org",
      password: "correct horse battery staple",
      confirmPassword: "correct horse battery staple",
    }, expect.any(Function));
    await expect(modalResult).resolves.toEqual({
      name: "Team Vault 2",
      organizationId: "org",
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
    const backupSetting = settings.find((s) => s.nameEl.text === t("vault.backupAcknowledge"))!;

    const orgDropdown = getDropdownComponents()[0]!;
    const [nameInput, passwordInput, confirmPasswordInput] = getTextComponents();
    const [backupToggle] = getToggleComponents();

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

    expect(backupToggle!.toggleEl.getAttribute("aria-labelledby")).toBe(backupSetting.nameEl.id);
    expect(backupToggle!.toggleEl.getAttribute("aria-describedby")).toBe(backupSetting.descEl.id);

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
