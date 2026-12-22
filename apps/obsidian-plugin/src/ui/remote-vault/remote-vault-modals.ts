import { App, Modal, Setting, type ButtonComponent } from "obsidian";

import { openExternalUrl } from "../../adapters/external-browser";
import { formatVaultPasswordValidationError, t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { submitOnEnter } from "../keyboard";
import { addPasswordRevealToggle } from "./password-field";
import {
  createPasswordRulesChecklist,
  createSoloPasswordWarning,
} from "./password-ui";
import type {
  CreateRemoteVaultInput,
} from "@synch/sync-client/remote";
import { validateVaultPassword } from "@synch/vault-crypto";

export async function openVaultLimitModal(
  app: App,
  options: { message: string; billingUrl?: string | null },
): Promise<void> {
  const modal = new VaultLimitModal(app, options);
  await modal.openAndWait();
}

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
    let passwordError: FormErrorRegion | null = null;
    const updatePasswordError = (): void => {
      passwordError?.setError(this.getPasswordValidationError());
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
      passwordError?.setError(null);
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
        passwordError?.setError(error instanceof Error ? error.message : String(error));
        updateCreateButtonState();
      }
    };

    new Setting(contentEl).setName(t("vault.createHeader")).setHeading();
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("vault.createHint"),
    });

    if (this.organizations.length > 0) {
      const organizationSetting = new Setting(contentEl).setName(t("sharing.organization"));
      organizationSetting.addDropdown((dropdown) => {
        for (const org of this.organizations) dropdown.addOption(org.id, org.name);
        dropdown.setValue(this.organizationId ?? "").onChange((value) => {
          this.organizationId = value;
        });
        labelSettingControl(organizationSetting, dropdown.selectEl);
      });
    }

    const vaultNameSetting = new Setting(contentEl)
      .setName(t("vault.name"))
      .setDesc(t("vault.nameDesc"));
    vaultNameSetting.addText((text) => {
      labelSettingControl(vaultNameSetting, text.inputEl);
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
    const passwordControls: HTMLInputElement[] = [];
    let passwordInputEl!: HTMLInputElement;
    const passwordSetting = new Setting(contentEl)
      .setName(t("vault.password"))
      .setDesc(t("vault.passwordDescCreate"));
    passwordSetting.addText((text) => {
      passwordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      labelSettingControl(passwordSetting, text.inputEl);
      text.setPlaceholder(t("vault.passwordPlaceholder")).onChange((value) => {
        this.password = value;
        checklist?.update(value);
        updatePasswordError();
        updateCreateButtonState();
      });
      submitOnEnter(text.inputEl, submitCreate);
    });
    addPasswordRevealToggle(passwordSetting, passwordInputEl);

    checklist = createPasswordRulesChecklist(contentEl);

    let confirmPasswordInputEl!: HTMLInputElement;
    const confirmPasswordSetting = new Setting(contentEl)
      .setName(t("vault.confirmPassword"))
      .setDesc(t("vault.confirmPasswordDesc"));
    confirmPasswordSetting.addText((text) => {
      confirmPasswordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      labelSettingControl(confirmPasswordSetting, text.inputEl);
      text
        .setPlaceholder(t("vault.passwordConfirmPlaceholder"))
        .onChange((value) => {
          this.confirmPassword = value;
          updatePasswordError();
          updateCreateButtonState();
        });
      submitOnEnter(text.inputEl, submitCreate);
    });
    addPasswordRevealToggle(confirmPasswordSetting, confirmPasswordInputEl);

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

    passwordError = createFormErrorRegion(contentEl, {
      cls: "synch-modal-error",
      controls: passwordControls,
    });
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
class VaultLimitModal extends Modal {
  private resolver: (() => void) | null = null;

  constructor(
    app: App,
    private readonly options: { message: string; billingUrl?: string | null },
  ) {
    super(app);
  }

  async openAndWait(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    new Setting(contentEl).setName(t("vault.limitReachedHeader")).setHeading();
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: this.options.message,
    });

    const actions = new Setting(contentEl).addButton((button) => {
      button.setButtonText(t("close")).onClick(() => {
        this.close();
      });
    });

    const billingUrl = this.options.billingUrl;
    if (billingUrl) {
      actions.addButton((button) => {
        button
          .setButtonText(t("subscription.upgrade"))
          .setCta()
          .onClick(() => {
            openExternalUrl(billingUrl);
            this.close();
          });
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.();
    this.resolver = null;
  }
}
