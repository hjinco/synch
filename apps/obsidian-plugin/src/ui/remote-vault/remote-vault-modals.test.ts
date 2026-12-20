import { App } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import {
  findButton,
  getCreatedElementTexts,
  getCreatedElements,
  getOpenModals,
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

  it("toggles password visibility on password fields", () => {
    void openCreateRemoteVaultModal(new App(), "Personal");

    const [, passwordInput, confirmPasswordInput] = getTextComponents();
    const toggles = getCreatedElements().filter((el) => el.classes.includes("synch-password-toggle"));

    expect(toggles).toHaveLength(2);
    expect(passwordInput?.inputEl.type).toBe("password");
    expect(confirmPasswordInput?.inputEl.type).toBe("password");

    toggles[0]?.click();
    expect(passwordInput?.inputEl.type).toBe("text");
    expect(confirmPasswordInput?.inputEl.type).toBe("password");

    toggles[0]?.click();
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
});
