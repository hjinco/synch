import { App, ConfirmationModal, Setting } from "obsidian";

import { openExternalUrl } from "../../adapters/external-browser";
import { formatVaultPasswordValidationError, t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { submitOnEnter } from "../keyboard";
import { addPasswordRevealToggle } from "./password-field";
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
): Promise<CreateRemoteVaultInput | null> {
  const modal = new CreateRemoteVaultModal(app, initialVaultName, organizations);
  return await modal.openAndWait();
}

class CreateRemoteVaultModal extends ConfirmationModal {
  private resolver: ((value: CreateRemoteVaultInput | null) => void) | null = null;
  private result: CreateRemoteVaultInput | null = null;
  private vaultName: string;
  private organizationId: string | undefined;
  private password = "";
  private confirmPassword = "";
  private submitting = false;

  constructor(app: App, initialVaultName: string, private readonly organizations: { id: string; name: string }[]) {
    super(app);
    this.vaultName = initialVaultName;
    this.organizationId = organizations[0]?.id;
    this.buildForm();
  }

  async openAndWait(): Promise<CreateRemoteVaultInput | null> {
    return await new Promise<CreateRemoteVaultInput | null>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  private buildForm(): void {
    const { contentEl } = this;
    contentEl.addClass("synch-create-vault");
    let createButton: { setDisabled(value: boolean): unknown } | null = null;
    const updateCreateButtonState = (): void => {
      const validationError = this.getValidationError();
      createButton?.setDisabled(this.submitting || validationError !== null);
    };
    let passwordError: FormErrorRegion | null = null;
    const updatePasswordError = (): void => {
      passwordError?.setError(this.getPasswordValidationError());
    };
    const submitCreate = async (): Promise<void> => {
      if (this.submitting) {
        return;
      }

      if (this.getValidationError() !== null) {
        updatePasswordError();
        updateCreateButtonState();
        return;
      }

      this.submitting = true;
      updateCreateButtonState();
      const confirmed = await new ConfirmCreateRemoteVaultBackupModal(this.app).openAndWait();
      if (!confirmed) {
        this.submitting = false;
        updateCreateButtonState();
        return;
      }

      this.result = {
        name: this.vaultName,
        ...(this.organizationId ? { organizationId: this.organizationId } : {}),
        password: this.password,
        confirmPassword: this.confirmPassword,
      };
      this.close();
    };

    this.setTitle(t("vault.createHeader"));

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
        updatePasswordError();
        updateCreateButtonState();
      });
      submitOnEnter(text.inputEl, submitCreate);
    });
    addPasswordRevealToggle(passwordSetting, passwordInputEl);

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

    passwordError = createFormErrorRegion(contentEl, {
      cls: "synch-modal-error",
      controls: passwordControls,
    });
    updatePasswordError();

    this.addCancelButton(t("cancel"));
    this.addButton((button) => {
      button.setButtonText(t("vault.create")).setCta().onClick(async () => {
        await submitCreate();
        // The form owns closing so cancelling the backup prompt keeps the inputs.
        return true;
      });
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

class ConfirmCreateRemoteVaultBackupModal extends ConfirmationModal {
  private resolver: ((value: boolean) => void) | null = null;
  private confirmed = false;

  async openAndWait(): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  onOpen(): void {
    const { contentEl } = this;
    this.setTitle(t("vault.backupHeader"));
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("vault.backupRisk"),
    });
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: t("vault.backupHint"),
    });

    this.addCancelButton(t("cancel"));
    this.addButton((button) => {
      button.setButtonText(t("vault.backupConfirm")).setCta().onClick(() => {
        this.confirmed = true;
      });
    });
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.(this.confirmed);
    this.resolver = null;
  }
}

class VaultLimitModal extends ConfirmationModal {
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
    this.setTitle(t("vault.limitReachedHeader"));
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: this.options.message,
    });

    this.addCancelButton(t("close"));

    const billingUrl = this.options.billingUrl;
    if (billingUrl) {
      this.addButton((button) => {
        button
          .setButtonText(t("subscription.upgrade"))
          .setCta()
          .onClick(() => {
            openExternalUrl(billingUrl);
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
