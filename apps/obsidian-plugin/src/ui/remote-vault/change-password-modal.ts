import { App, Modal, Setting, type ButtonComponent } from "obsidian";
import { validateVaultPassword } from "@synch/vault-crypto";

import { formatVaultPasswordValidationError, t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { submitOnEnter } from "../keyboard";
import { addPasswordRevealToggle } from "./password-field";
import { createPasswordRulesChecklist, createSoloPasswordWarning } from "./password-ui";

export interface ChangeVaultPasswordInput {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export async function openChangeVaultPasswordModal(
  app: App,
  onSubmit: (input: ChangeVaultPasswordInput) => Promise<void>,
): Promise<boolean> {
  const modal = new ChangeVaultPasswordModal(app, onSubmit);
  return await modal.openAndWait();
}

export class ChangeVaultPasswordModal extends Modal {
  private resolver: ((changed: boolean) => void) | null = null;
  private changed = false;
  private currentPassword = "";
  private newPassword = "";
  private confirmPassword = "";
  private submitting = false;

  constructor(
    app: App,
    private readonly onSubmit: (input: ChangeVaultPasswordInput) => Promise<void>,
  ) {
    super(app);
  }

  async openAndWait(): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  close(): void {
    if (!this.submitting) {
      super.close();
    }
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    let submitButton: ButtonComponent | null = null;
    let cancelButton: ButtonComponent | null = null;
    let errorRegion: FormErrorRegion | null = null;

    const updateButtonState = (): void => {
      submitButton?.setDisabled(this.submitting || this.getValidationError() !== null);
      cancelButton?.setDisabled(this.submitting);
    };

    const updateValidationError = (): void => {
      errorRegion?.setError(this.getInlineValidationError());
    };

    const submit = async (): Promise<void> => {
      if (this.submitting) return;
      const validationError = this.getValidationError();
      if (validationError !== null) {
        errorRegion?.setError(validationError);
        updateButtonState();
        return;
      }

      this.submitting = true;
      errorRegion?.setError(null);
      updateButtonState();
      try {
        await this.onSubmit({
          currentPassword: this.currentPassword,
          newPassword: this.newPassword,
          confirmPassword: this.confirmPassword,
        });
        this.changed = true;
        this.submitting = false;
        this.close();
      } catch (error) {
        this.submitting = false;
        errorRegion?.setError(error instanceof Error ? error.message : String(error));
        updateButtonState();
      }
    };

    new Setting(contentEl).setName(t("vault.changePasswordHeader")).setHeading();
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("vault.changePasswordHint"),
    });

    const passwordControls: HTMLInputElement[] = [];

    let currentPasswordInputEl!: HTMLInputElement;
    const currentPasswordSetting = new Setting(contentEl).setName(t("vault.currentPassword"));
    currentPasswordSetting.addText((text) => {
      currentPasswordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "current-password";
      labelSettingControl(currentPasswordSetting, text.inputEl);
      text.setPlaceholder(t("vault.currentPasswordPlaceholder")).onChange((value) => {
        this.currentPassword = value;
        updateValidationError();
        updateButtonState();
      });
      submitOnEnter(text.inputEl, submit);
    });
    addPasswordRevealToggle(currentPasswordSetting, currentPasswordInputEl);

    let checklist: ReturnType<typeof createPasswordRulesChecklist> | null = null;
    let newPasswordInputEl!: HTMLInputElement;
    const newPasswordSetting = new Setting(contentEl).setName(t("vault.newPassword"));
    newPasswordSetting.addText((text) => {
      newPasswordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      labelSettingControl(newPasswordSetting, text.inputEl);
      text.setPlaceholder(t("vault.newPasswordPlaceholder")).onChange((value) => {
        this.newPassword = value;
        checklist?.update(value);
        updateValidationError();
        updateButtonState();
      });
      submitOnEnter(text.inputEl, submit);
    });
    addPasswordRevealToggle(newPasswordSetting, newPasswordInputEl);

    checklist = createPasswordRulesChecklist(contentEl);

    let confirmPasswordInputEl!: HTMLInputElement;
    const confirmPasswordSetting = new Setting(contentEl).setName(t("vault.confirmNewPassword"));
    confirmPasswordSetting.addText((text) => {
      confirmPasswordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      labelSettingControl(confirmPasswordSetting, text.inputEl);
      text.setPlaceholder(t("vault.passwordConfirmPlaceholder")).onChange((value) => {
        this.confirmPassword = value;
        updateValidationError();
        updateButtonState();
      });
      submitOnEnter(text.inputEl, submit);
    });
    addPasswordRevealToggle(confirmPasswordSetting, confirmPasswordInputEl);

    createSoloPasswordWarning(contentEl);

    errorRegion = createFormErrorRegion(contentEl, {
      cls: "synch-modal-error",
      controls: passwordControls,
    });

    new Setting(contentEl)
      .addButton((button) => {
        cancelButton = button;
        button.setButtonText(t("cancel")).onClick(() => {
          this.close();
        });
      })
      .addButton((button) => {
        submitButton = button;
        button.setButtonText(t("vault.updatePassword")).setCta().onClick(submit);
        updateButtonState();
      });
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.(this.changed);
    this.resolver = null;
  }

  private getValidationError(): string | null {
    if (!this.currentPassword) {
      return t("vault.currentPasswordRequired");
    }

    const passwordValidation = validateVaultPassword(this.newPassword);
    if (!passwordValidation.ok) {
      return formatVaultPasswordValidationError(passwordValidation);
    }

    if (this.newPassword !== this.confirmPassword) {
      return t("vault.passwordMismatch");
    }

    return null;
  }

  private getInlineValidationError(): string | null {
    if (this.newPassword === "" && this.confirmPassword === "") {
      return null;
    }

    const passwordValidation = validateVaultPassword(this.newPassword);
    if (!passwordValidation.ok) {
      return formatVaultPasswordValidationError(passwordValidation);
    }

    if (this.confirmPassword !== "" && this.newPassword !== this.confirmPassword) {
      return t("vault.passwordMismatch");
    }

    return null;
  }
}
