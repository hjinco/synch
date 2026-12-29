import { App, ConfirmationModal, Setting, type BaseComponent, type ButtonComponent } from "obsidian";
import { validateVaultPassword } from "@synch/vault-crypto";

import { formatVaultPasswordValidationError, t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { submitOnEnter } from "../keyboard";
import {
  addPasswordRevealToggle,
  createPasswordRecoveryWarning,
  createPasswordRulesChecklist,
} from "./password-field";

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

export class ChangeVaultPasswordModal extends ConfirmationModal {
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
    this.buildForm();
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

  private buildForm(): void {
    const { contentEl } = this;
    contentEl.addClass("synch-change-password");

    const controls: BaseComponent[] = [];
    let submitButton: ButtonComponent | null = null;
    let errorRegion: FormErrorRegion | null = null;

    const updateButtonState = (): void => {
      submitButton?.setDisabled(this.submitting || this.getValidationError() !== null);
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
      for (const control of controls) control.setDisabled(true);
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
        for (const control of controls) control.setDisabled(false);
        errorRegion?.setError(error instanceof Error ? error.message : String(error));
        updateButtonState();
      }
    };

    this.setTitle(t("vault.changePasswordHeader"));
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("vault.changePasswordHint"),
    });

    const passwordControls: HTMLInputElement[] = [];

    let currentPasswordInputEl!: HTMLInputElement;
    const currentPasswordSetting = new Setting(contentEl).setName(t("vault.currentPassword"));
    currentPasswordSetting.addText((text) => {
      controls.push(text);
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
    controls.push(addPasswordRevealToggle(currentPasswordSetting, currentPasswordInputEl));

    let checklist: ReturnType<typeof createPasswordRulesChecklist> | null = null;
    let newPasswordInputEl!: HTMLInputElement;
    const newPasswordSetting = new Setting(contentEl).setName(t("vault.newPassword"));
    newPasswordSetting.addText((text) => {
      controls.push(text);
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
    controls.push(addPasswordRevealToggle(newPasswordSetting, newPasswordInputEl));

    checklist = createPasswordRulesChecklist(contentEl);

    let confirmPasswordInputEl!: HTMLInputElement;
    const confirmPasswordSetting = new Setting(contentEl).setName(t("vault.confirmNewPassword"));
    confirmPasswordSetting.addText((text) => {
      controls.push(text);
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
    controls.push(addPasswordRevealToggle(confirmPasswordSetting, confirmPasswordInputEl));

    createPasswordRecoveryWarning(contentEl);

    errorRegion = createFormErrorRegion(contentEl, {
      cls: "synch-modal-error",
      controls: passwordControls,
    });
    updateValidationError();

    this.addCancelButton(t("cancel"));
    this.addButton((button) => {
      button.setButtonText(t("vault.updatePassword")).setCta().onClick(async () => {
        await submit();
        return true;
      });
      submitButton = button;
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
