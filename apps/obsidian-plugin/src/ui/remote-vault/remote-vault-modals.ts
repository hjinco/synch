import { App, Modal, Setting, type ButtonComponent } from "obsidian";

import { formatVaultPasswordValidationError, t } from "../../i18n";
import { submitOnEnter } from "../keyboard";
import {
  attachPasswordVisibilityToggle,
  createPasswordRulesChecklist,
  createSoloPasswordWarning,
} from "./password-ui";
import type {
  CreateRemoteVaultInput,
} from "@synch/sync-client/remote";
import { validateVaultPassword } from "@synch/vault-crypto";

export async function openCreateRemoteVaultModal(
  app: App,
  initialVaultName: string,
  organizations: { id: string; name: string }[] = [],
  onSubmit?: (input: CreateRemoteVaultInput) => Promise<void>,
): Promise<CreateRemoteVaultInput | null> {
  const modal = new CreateRemoteVaultModal(app, initialVaultName, organizations, onSubmit);
  return await modal.openAndWait();
}

class CreateRemoteVaultModal extends Modal {
  private resolver: ((value: CreateRemoteVaultInput | null) => void) | null = null;
  private result: CreateRemoteVaultInput | null = null;
  private vaultName: string;
  private organizationId: string | undefined;
  private password = "";
  private confirmPassword = "";
  private backupConfirmed = false;
  private submitting = false;

  constructor(
    app: App,
    initialVaultName: string,
    private readonly organizations: { id: string; name: string }[],
    private readonly onSubmit?: (input: CreateRemoteVaultInput) => Promise<void>,
  ) {
    super(app);
    this.vaultName = initialVaultName;
    this.organizationId = organizations[0]?.id;
  }

  async openAndWait(): Promise<CreateRemoteVaultInput | null> {
    return await new Promise<CreateRemoteVaultInput | null>((resolve) => {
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
    let createButton: ButtonComponent | null = null;
    let cancelButton: ButtonComponent | null = null;
    const updateCreateButtonState = (): void => {
      const validationError = this.getValidationError();
      createButton?.setDisabled(this.submitting || validationError !== null || !this.backupConfirmed);
      cancelButton?.setDisabled(this.submitting);
    };
    let errorEl: HTMLElement | null = null;
    const updatePasswordError = (): void => {
      errorEl?.setText(this.getPasswordValidationError() ?? "");
    };
    const submitCreate = async (): Promise<void> => {
      if (this.submitting) {
        return;
      }

      if (this.getValidationError() !== null || !this.backupConfirmed) {
        updatePasswordError();
        updateCreateButtonState();
        return;
      }

      const input: CreateRemoteVaultInput = {
        name: this.vaultName,
        ...(this.organizationId ? { organizationId: this.organizationId } : {}),
        password: this.password,
        confirmPassword: this.confirmPassword,
      };

      this.submitting = true;
      errorEl?.setText("");
      updateCreateButtonState();
      try {
        if (this.onSubmit) {
          await this.onSubmit(input);
        }
        this.result = input;
        this.submitting = false;
        this.close();
      } catch (error) {
        this.submitting = false;
        errorEl?.setText(error instanceof Error ? error.message : String(error));
        updateCreateButtonState();
      }
    };

    new Setting(contentEl).setName(t("vault.createHeader")).setHeading();
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("vault.createHint"),
    });

    if (this.organizations.length > 0) new Setting(contentEl).setName(t("sharing.organization")).addDropdown(dropdown => {
      for (const org of this.organizations) dropdown.addOption(org.id, org.name);
      dropdown.setValue(this.organizationId ?? "").onChange(value => { this.organizationId = value; });
    });

    new Setting(contentEl)
      .setName(t("vault.name"))
      .setDesc(t("vault.nameDesc"))
      .addText((text) => {
        text
          .setPlaceholder(t("vault.namePlaceholder"))
          .setValue(this.vaultName)
          .onChange((value) => {
            this.vaultName = value.trim();
            updateCreateButtonState();
          });
        submitOnEnter(text.inputEl, submitCreate);
      });

    let checklist: ReturnType<typeof createPasswordRulesChecklist> | null = null;
    const passwordSetting = new Setting(contentEl)
      .setName(t("vault.password"))
      .setDesc(t("vault.passwordDescCreate"));
    passwordSetting.addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      text.setPlaceholder(t("vault.passwordPlaceholder")).onChange((value) => {
        this.password = value;
        checklist?.update(value);
        updatePasswordError();
        updateCreateButtonState();
      });
      submitOnEnter(text.inputEl, submitCreate);
      attachPasswordVisibilityToggle(passwordSetting, text.inputEl);
    });

    checklist = createPasswordRulesChecklist(contentEl);

    const confirmPasswordSetting = new Setting(contentEl)
      .setName(t("vault.confirmPassword"))
      .setDesc(t("vault.confirmPasswordDesc"));
    confirmPasswordSetting.addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      text
        .setPlaceholder(t("vault.passwordConfirmPlaceholder"))
        .onChange((value) => {
          this.confirmPassword = value;
          updatePasswordError();
          updateCreateButtonState();
        });
      submitOnEnter(text.inputEl, submitCreate);
      attachPasswordVisibilityToggle(confirmPasswordSetting, text.inputEl);
    });

    createSoloPasswordWarning(contentEl);

    new Setting(contentEl)
      .setName(t("vault.backupAcknowledge"))
      .setDesc(t("vault.backupRisk"))
      .addToggle((toggle) => {
        toggle.setValue(this.backupConfirmed).onChange((value) => {
          this.backupConfirmed = value;
          updateCreateButtonState();
        });
      });

    errorEl = contentEl.createEl("p", {
      cls: "synch-modal-error",
    });
    errorEl.setAttribute("role", "alert");
    updatePasswordError();

    new Setting(contentEl)
      .addButton((button) => {
        cancelButton = button;
        button.setButtonText(t("cancel")).onClick(() => {
          this.close();
        });
      })
      .addButton((button) => {
        button.setButtonText(t("vault.create")).setCta().onClick(submitCreate);
        createButton = button;
        updateCreateButtonState();
      });
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.(this.result);
    this.resolver = null;
  }

  private getValidationError(): string | null {
    if (!this.vaultName.trim()) {
      return t("vault.nameRequired");
    }

    const passwordValidation = validateVaultPassword(this.password);
    if (!passwordValidation.ok) {
      return formatVaultPasswordValidationError(passwordValidation);
    }

    if (this.password !== this.confirmPassword) {
      return t("vault.passwordMismatch");
    }

    return null;
  }

  private getPasswordValidationError(): string | null {
    if (this.password === "" && this.confirmPassword === "") {
      return null;
    }

    const passwordValidation = validateVaultPassword(this.password);
    if (!passwordValidation.ok) {
      return formatVaultPasswordValidationError(passwordValidation);
    }

    if (this.confirmPassword !== "" && this.password !== this.confirmPassword) {
      return t("vault.passwordMismatch");
    }

    return null;
  }
}
